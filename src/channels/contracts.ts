// Channel-neutral contracts; external credentials never form part of a user context.
export interface UserContext {ownerId:string}
export interface AudioReference {id:string;mime_type:string;sha256?:string}
export interface MessageTransport {
  sendText(to:string,text:string,correlation:string):Promise<string>;
  downloadAudio(audio:AudioReference):Promise<{bytes:Buffer;mime:string}>;
}
// Future Google/notes/memory services must receive both an authenticated owner
// and an owner-scoped connection/resource ID. No implementation is activated here.
export interface PrivateConnectionReference {ownerId:string;connectionId:string}
