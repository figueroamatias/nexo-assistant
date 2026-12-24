import type { Config } from '../config.js';
import type { Database } from '../providers/database.js';
import { NotesService } from './service.js';
export function createNotes(db:Database,config:Config):NotesService|undefined {
  if(!config.NOTES_ENABLED)return undefined;
  return new NotesService(db,{encryptionKey:config.NOTES_ENCRYPTION_KEY!,forbiddenRepos:config.NOTES_FORBIDDEN_REPOS.split(','),atomic:config.NOTES_ATOMIC_COMMITS});
}
