import {BaseCheckpointSaver,copyCheckpoint} from '@langchain/langgraph';

const encoder=new TextEncoder();
const decoder=new TextDecoder();
const WRITES_IDX_MAP={__error__:-1,__scheduled__:-2,__interrupt__:-3,__resume__:-4};

function toBytes(jsonValue){
 return encoder.encode(typeof jsonValue==='string'?jsonValue:JSON.stringify(jsonValue));
}

async function dumpJson(serde,value){
 const [,bytes]=await serde.dumpsTyped(value);
 return JSON.parse(decoder.decode(bytes));
}

export function buildThreadId(tenantId,establishmentId,phone){
 return `${tenantId}:${establishmentId}:${phone}`;
}

export class PostgresRlsCheckpointSaver extends BaseCheckpointSaver {
 constructor({scope,tenantId,establishmentId,keepLatest=15,serde}={}){
  super(serde);
  if(typeof scope!=='function')throw new Error('PostgresRlsCheckpointSaver requires a scope(fn) runner');
  if(!tenantId||!establishmentId)throw new Error('PostgresRlsCheckpointSaver requires tenantId and establishmentId');
  this.scope=scope;
  this.tenantId=tenantId;
  this.establishmentId=establishmentId;
  this.keepLatest=keepLatest;
 }

 async _loadWrites(c,threadId,checkpointNs,checkpointId){
  const {rows}=await c.query(
   `SELECT task_id, channel, value
    FROM bansir.assistant_checkpoint_writes
    WHERE tenant_id=$1 AND establishment_id=$2 AND thread_id=$3 AND checkpoint_ns=$4 AND checkpoint_id=$5
    ORDER BY task_id ASC, idx ASC`,
   [this.tenantId,this.establishmentId,threadId,checkpointNs,checkpointId]
  );
  return Promise.all(rows.map(async row=>[
   row.task_id,
   row.channel,
   await this.serde.loadsTyped('json',toBytes(row.value))
  ]));
 }

 async getTuple(config){
  const threadId=config?.configurable?.thread_id;
  if(!threadId)return undefined;
  const checkpointNs=config?.configurable?.checkpoint_ns??'';
  const requestedId=config?.configurable?.checkpoint_id;

  return this.scope(async c=>{
   const {rows:[row]}=requestedId
    ?await c.query(
      `SELECT checkpoint_id, parent_checkpoint_id, checkpoint, metadata
       FROM bansir.assistant_checkpoints
       WHERE tenant_id=$1 AND establishment_id=$2 AND thread_id=$3 AND checkpoint_ns=$4 AND checkpoint_id=$5`,
      [this.tenantId,this.establishmentId,threadId,checkpointNs,requestedId]
     )
    :await c.query(
      `SELECT checkpoint_id, parent_checkpoint_id, checkpoint, metadata
       FROM bansir.assistant_checkpoints
       WHERE tenant_id=$1 AND establishment_id=$2 AND thread_id=$3 AND checkpoint_ns=$4
       ORDER BY checkpoint_id DESC LIMIT 1`,
      [this.tenantId,this.establishmentId,threadId,checkpointNs]
     );
   if(!row)return undefined;

   const [checkpoint,metadata,pendingWrites]=await Promise.all([
    this.serde.loadsTyped('json',toBytes(row.checkpoint)),
    this.serde.loadsTyped('json',toBytes(row.metadata||{})),
    this._loadWrites(c,threadId,checkpointNs,row.checkpoint_id)
   ]);

   const tuple={
    config:{configurable:{thread_id:threadId,checkpoint_ns:checkpointNs,checkpoint_id:row.checkpoint_id}},
    checkpoint,
    metadata,
    pendingWrites
   };
   if(row.parent_checkpoint_id){
    tuple.parentConfig={configurable:{thread_id:threadId,checkpoint_ns:checkpointNs,checkpoint_id:row.parent_checkpoint_id}};
   }
   return tuple;
  });
 }

 async *list(config,options={}){
  const threadId=config?.configurable?.thread_id;
  if(!threadId)return;
  const checkpointNs=config?.configurable?.checkpoint_ns??'';
  const beforeId=options?.before?.configurable?.checkpoint_id||null;
  const limit=Number.isInteger(options?.limit)&&options.limit>0?Math.min(options.limit,100):50;

  const tuples=await this.scope(async c=>{
   const {rows}=await c.query(
    `SELECT checkpoint_id, parent_checkpoint_id, checkpoint, metadata
     FROM bansir.assistant_checkpoints
     WHERE tenant_id=$1 AND establishment_id=$2 AND thread_id=$3 AND checkpoint_ns=$4
       AND ($5::text IS NULL OR checkpoint_id < $5)
     ORDER BY checkpoint_id DESC
     LIMIT $6`,
    [this.tenantId,this.establishmentId,threadId,checkpointNs,beforeId,limit]
   );
   const out=[];
   for(const row of rows){
    const metadata=await this.serde.loadsTyped('json',toBytes(row.metadata||{}));
    if(options?.filter&&!Object.entries(options.filter).every(([k,v])=>metadata?.[k]===v))continue;
    const [checkpoint,pendingWrites]=await Promise.all([
     this.serde.loadsTyped('json',toBytes(row.checkpoint)),
     this._loadWrites(c,threadId,checkpointNs,row.checkpoint_id)
    ]);
    const tuple={
     config:{configurable:{thread_id:threadId,checkpoint_ns:checkpointNs,checkpoint_id:row.checkpoint_id}},
     checkpoint,
     metadata,
     pendingWrites
    };
    if(row.parent_checkpoint_id){
     tuple.parentConfig={configurable:{thread_id:threadId,checkpoint_ns:checkpointNs,checkpoint_id:row.parent_checkpoint_id}};
    }
    out.push(tuple);
   }
   return out;
  });

  for(const tuple of tuples)yield tuple;
 }

 async put(config,checkpoint,metadata){
  const threadId=config?.configurable?.thread_id;
  if(!threadId)throw new Error('Missing configurable.thread_id in LangGraph config');
  const checkpointNs=config?.configurable?.checkpoint_ns??'';
  const parentId=config?.configurable?.checkpoint_id||null;
  const prepared=copyCheckpoint(checkpoint);
  const [checkpointJson,metadataJson]=await Promise.all([
   dumpJson(this.serde,prepared),
   dumpJson(this.serde,metadata||{})
  ]);

  await this.scope(async c=>{
   await c.query(
    `INSERT INTO bansir.assistant_checkpoints(
      tenant_id, establishment_id, thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, checkpoint, metadata
     ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)
     ON CONFLICT (tenant_id, establishment_id, thread_id, checkpoint_ns, checkpoint_id)
     DO UPDATE SET checkpoint=EXCLUDED.checkpoint, metadata=EXCLUDED.metadata, parent_checkpoint_id=EXCLUDED.parent_checkpoint_id`,
    [this.tenantId,this.establishmentId,threadId,checkpointNs,checkpoint.id,parentId,JSON.stringify(checkpointJson),JSON.stringify(metadataJson)]
   );
   if(this.keepLatest>0){
    await c.query(
     `WITH stale AS (
       SELECT checkpoint_id FROM bansir.assistant_checkpoints
       WHERE tenant_id=$1 AND establishment_id=$2 AND thread_id=$3 AND checkpoint_ns=$4
       ORDER BY checkpoint_id DESC OFFSET $5
      )
      DELETE FROM bansir.assistant_checkpoint_writes
      WHERE tenant_id=$1 AND establishment_id=$2 AND thread_id=$3 AND checkpoint_ns=$4
        AND checkpoint_id IN (SELECT checkpoint_id FROM stale)`,
     [this.tenantId,this.establishmentId,threadId,checkpointNs,this.keepLatest]
    );
    await c.query(
     `DELETE FROM bansir.assistant_checkpoints
      WHERE tenant_id=$1 AND establishment_id=$2 AND thread_id=$3 AND checkpoint_ns=$4
        AND checkpoint_id IN (
         SELECT checkpoint_id FROM bansir.assistant_checkpoints
         WHERE tenant_id=$1 AND establishment_id=$2 AND thread_id=$3 AND checkpoint_ns=$4
         ORDER BY checkpoint_id DESC OFFSET $5
        )`,
     [this.tenantId,this.establishmentId,threadId,checkpointNs,this.keepLatest]
    );
   }
  });

  return {configurable:{thread_id:threadId,checkpoint_ns:checkpointNs,checkpoint_id:checkpoint.id}};
 }

 async putWrites(config,writes,taskId){
  const threadId=config?.configurable?.thread_id;
  const checkpointId=config?.configurable?.checkpoint_id;
  if(!threadId||checkpointId===undefined)return;
  const checkpointNs=config?.configurable?.checkpoint_ns??'';
  if(!Array.isArray(writes)||!writes.length)return;

  const serialized=await Promise.all(writes.map(async([channel,value],i)=>{
   const idx=WRITES_IDX_MAP[channel]??i;
   return {idx,channel,valueJson:await dumpJson(this.serde,value)};
  }));

  await this.scope(async c=>{
   for(const item of serialized){
    if(item.idx>=0){
     await c.query(
      `INSERT INTO bansir.assistant_checkpoint_writes(
        tenant_id, establishment_id, thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, value
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
       ON CONFLICT DO NOTHING`,
      [this.tenantId,this.establishmentId,threadId,checkpointNs,String(checkpointId),String(taskId),item.idx,item.channel,JSON.stringify(item.valueJson)]
     );
    }else{
     await c.query(
      `INSERT INTO bansir.assistant_checkpoint_writes(
        tenant_id, establishment_id, thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, value
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
       ON CONFLICT (tenant_id, establishment_id, thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
       DO UPDATE SET channel=EXCLUDED.channel, value=EXCLUDED.value`,
      [this.tenantId,this.establishmentId,threadId,checkpointNs,String(checkpointId),String(taskId),item.idx,item.channel,JSON.stringify(item.valueJson)]
     );
    }
   }
  });
 }

 async deleteThread(threadId){
  if(!threadId)return;
  await this.scope(async c=>{
   await c.query(
    'DELETE FROM bansir.assistant_checkpoint_writes WHERE tenant_id=$1 AND establishment_id=$2 AND thread_id=$3',
    [this.tenantId,this.establishmentId,threadId]
   );
   await c.query(
    'DELETE FROM bansir.assistant_checkpoints WHERE tenant_id=$1 AND establishment_id=$2 AND thread_id=$3',
    [this.tenantId,this.establishmentId,threadId]
   );
  });
 }
}
