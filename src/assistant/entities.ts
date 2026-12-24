/**
 * Gemini sometimes returns HTML entities inside its JSON strings («prueba de recuperaci&oacute;n», live T-038 2026-11-24):
 * the user wrote «ó», the draft title came back as «&oacute;» and the preview, the confirmation and the reminder showed it.
 * WhatsApp is plain text, so model strings are decoded before validation. An entity the user typed literally is kept.
 */
const named:Record<string,string>={
  amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' ',
  aacute:'á',eacute:'é',iacute:'í',oacute:'ó',uacute:'ú',Aacute:'Á',Eacute:'É',Iacute:'Í',Oacute:'Ó',Uacute:'Ú',
  agrave:'à',egrave:'è',igrave:'ì',ograve:'ò',ugrave:'ù',acirc:'â',ecirc:'ê',ocirc:'ô',ccedil:'ç',Ccedil:'Ç',
  ntilde:'ñ',Ntilde:'Ñ',uuml:'ü',Uuml:'Ü',iquest:'¿',iexcl:'¡',laquo:'«',raquo:'»',ordm:'º',ordf:'ª',deg:'°',
  euro:'€',hellip:'…',ndash:'–',mdash:'—',lsquo:'‘',rsquo:'’',ldquo:'“',rdquo:'”',middot:'·',bull:'•',
};
export function decodeModelText(text:string,userText:string):string {
  return text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z]{2,8}));/g,(entity,dec:string|undefined,hex:string|undefined,name:string|undefined)=>{
    if(userText.includes(entity))return entity;
    if(name!==undefined)return named[name]??entity;
    const cp=dec!==undefined?Number(dec):parseInt(hex!,16);
    // No control characters or lone surrogates from a numeric entity.
    return cp>=0x20&&cp!==0x7f&&cp<=0x10ffff&&!(cp>=0xd800&&cp<=0xdfff)?String.fromCodePoint(cp):entity;
  });
}
/** Every string inside a model result (keys stay as they are); one pass, so «&amp;oacute;» becomes «&oacute;», not «ó». */
export function decodeModelStrings<T>(value:T,userText:string):T {
  if(typeof value==='string')return decodeModelText(value,userText) as T;
  if(Array.isArray(value))return value.map(v=>decodeModelStrings(v,userText)) as T;
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,decodeModelStrings(v,userText)])) as T;
  return value;
}
