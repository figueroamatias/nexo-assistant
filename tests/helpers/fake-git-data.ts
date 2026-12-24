import { createHash } from 'node:crypto';

/** Synthetic GitHub Git Data API (blobs, trees, commits and a fast-forward-only ref update) over an in-memory repository. */
const sha1=(s:string)=>createHash('sha1').update(s).digest('hex');
export interface FakeCommit {sha:string;files:Array<{filename:string;status:string}>}
export interface FakeRepo {files:Map<string,string>;commits:FakeCommit[]}
export interface GitDataHooks {
  /** Runs right before the ref update (use it to move the branch, as a concurrent push would). */
  beforePatch?:()=>void;
  /** After the ref update was applied, answer this instead (a lost response): the write happened but the client cannot know.  */
  lostResponse?:boolean;
  /** Status to answer to every Git Data call instead of working (for example 403 for a token without access). */
  denied?:number;
}
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});

export function createGitData(repo:()=>FakeRepo,hooks:()=>GitDataHooks=()=>({})) {
  let counter=0;
  const blobs=new Map<string,string>();
  const trees=new Map<string,Array<{path:string;sha:string}>>();
  const pending=new Map<string,{tree:string;parent:string;message:string}>();
  const calls:Array<{method:string;path:string}>=[];
  const handle=(rest:string,method:string,rawBody:unknown):Response|undefined=>{
    if(!rest.startsWith('/git/blobs')&&!rest.startsWith('/git/trees')&&!rest.startsWith('/git/commits')&&!rest.startsWith('/git/refs'))return undefined;
    if(method==='GET'&&(rest.startsWith('/git/blobs/')||rest.startsWith('/git/trees/')))return undefined;
    calls.push({method,path:rest});
    const denied=hooks().denied;if(denied)return json({},denied);
    const body=(rawBody?JSON.parse(String(rawBody)):{}) as Record<string,unknown>;
    const state=repo();
    if(method==='POST'&&rest==='/git/blobs') {
      const text=Buffer.from(String(body.content),'base64').toString('utf8');const sha=sha1(text);blobs.set(sha,text);return json({sha},201);
    }
    if(method==='POST'&&rest==='/git/trees') {
      const entries=(body.tree as Array<{path:string;sha:string;mode:string;type:string}>).map(e=>({path:e.path,sha:e.sha}));
      if(entries.some(e=>!blobs.has(e.sha)))return json({},422);
      const sha=sha1(`tree-${counter++}`);trees.set(sha,entries);return json({sha},201);
    }
    if(method==='POST'&&rest==='/git/commits') {
      const parents=body.parents as string[];
      if(!trees.has(String(body.tree))||parents.length!==1||!state.commits.some(c=>c.sha===parents[0]))return json({},422);
      const sha=sha1(`pending-${counter++}-${String(body.message)}`);
      pending.set(sha,{tree:String(body.tree),parent:parents[0]!,message:String(body.message)});return json({sha},201);
    }
    const one=/^\/git\/commits\/([a-f0-9]{40})$/.exec(rest);
    if(method==='GET'&&one)return state.commits.some(c=>c.sha===one[1])||pending.has(one[1]!)?json({tree:{sha:sha1(`tree-of-${one[1]}`)}}):json({},404);
    if(method==='PATCH'&&rest==='/git/refs/heads/main') {
      hooks().beforePatch?.();
      const commit=pending.get(String(body.sha));
      if(!commit||body.force===true)return json({},422);
      // Fast-forward only: the parent must still be the tip.
      if(commit.parent!==state.commits.at(-1)!.sha)return json({message:'Update is not a fast forward'},422);
      const changed:Array<{filename:string;status:string}>=[];
      for(const entry of trees.get(commit.tree)!) {
        changed.push({filename:entry.path,status:state.files.has(entry.path)?'modified':'added'});
        state.files.set(entry.path,blobs.get(entry.sha)!);
      }
      state.commits.push({sha:String(body.sha),files:changed});
      return hooks().lostResponse?json({},502):json({ref:'refs/heads/main'});
    }
    return json({},404);
  };
  return {handle,calls,messages:()=>[...pending.values()].map(c=>c.message)};
}
