import { z } from 'zod';
import { asUser,type Database } from '../providers/database.js';
const settings=z.object({
  timezone:z.string().max(100).refine(value=>{try {new Intl.DateTimeFormat('es',{timeZone:value});return true;}catch{return false;}}),
  locale:z.enum(['es-AR','es','en']),transcriptionEnabled:z.boolean(),
  preferences:z.object({tone:z.enum(['neutral','concise']).optional()}).strict(),
}).strict();
export class AssistantSettings {
  constructor(private db:Database,private owner:string) {}
  async get() {
    return asUser(this.db,this.owner,async client=>(await client.query(`SELECT timezone,locale,preferences,transcription_enabled,version
      FROM nexo.assistant_settings WHERE owner_id=$1`,[this.owner])).rows[0]);
  }
  async update(value:unknown) {
    const parsed=settings.safeParse(value);if(!parsed.success)throw new Error('invalid_assistant_settings');
    const v=parsed.data;
    return asUser(this.db,this.owner,async client=>{
      await client.query(`UPDATE nexo.assistant_settings SET timezone=$2,locale=$3,preferences=$4::jsonb,transcription_enabled=$5,
        version=version+1,updated_at=now() WHERE owner_id=$1`,[this.owner,v.timezone,v.locale,JSON.stringify(v.preferences),v.transcriptionEnabled]);
    });
  }
}
