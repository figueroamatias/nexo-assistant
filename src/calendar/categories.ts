import { CalendarError } from './http.js';

export type CalendarKind='final'|'parcial'|'cursada'|'entrega'|'trabajo'|'social'|'tramite'|'salud'|'otro';
export interface CalendarCategory {calendar:'Principal'|'Facultad';color?:string;colorId?:string}

export const calendarCategories:Record<CalendarKind,CalendarCategory>={
  final:{calendar:'Facultad',color:'rojo',colorId:'11'},
  parcial:{calendar:'Facultad',color:'naranja',colorId:'6'},
  cursada:{calendar:'Facultad',color:'azul',colorId:'9'},
  entrega:{calendar:'Facultad',color:'azul',colorId:'9'},
  trabajo:{calendar:'Principal',color:'gris',colorId:'8'},
  social:{calendar:'Principal',color:'verde',colorId:'2'},
  tramite:{calendar:'Principal',color:'violeta',colorId:'3'},
  salud:{calendar:'Principal',color:'violeta',colorId:'3'},
  otro:{calendar:'Principal'},
};

const palette=[
  ['1','lavanda'],['2','salvia'],['3','uva'],['4','flamenco'],['5','banana'],['6','mandarina'],
  ['7','pavo real'],['8','grafito'],['9','arándano'],['10','albahaca'],['11','tomate'],
] as const;
const aliases:Record<string,string>={verde:'2',violeta:'3',morado:'3',naranja:'6',gris:'8',azul:'9',rojo:'11'};
const plain=(value:string)=>value.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().replace(/\s+/g,' ').trim();
const paletteByName=new Map(palette.map(([id,name])=>[plain(name),id]));
const paletteName=new Map<string,string>(palette.map(([id,name])=>[id,name]));

export function calendarKind(value:string|undefined):CalendarKind {
  const normalized=plain(value??'');
  return (Object.hasOwn(calendarCategories,normalized)?normalized:'otro') as CalendarKind;
}

/** Restricted academic kinds need a literal whole-word citation from the model or the title itself. */
export function evidencedKind(kind:CalendarKind,evidence:string|undefined,title:string|undefined):CalendarKind {
  if(!['final','parcial','cursada','entrega'].includes(kind))return kind;
  const text=plain(`${evidence??''} ${title??''}`);
  return new RegExp(`(^|[^a-z0-9])${kind}(?:es|s)?(?=$|[^a-z0-9])`,'u').test(text)?kind:'otro';
}

export function resolveCalendarColor(value:string|undefined):{name:string;id:string}|undefined {
  if(value===undefined||!value.trim())return undefined;
  const normalized=plain(value),id=aliases[normalized]??paletteByName.get(normalized);
  if(!id)throw new CalendarError('invalid_color');
  const preferred:Record<string,string>={'2':'verde','3':'violeta','6':'naranja','8':'gris','9':'azul','11':'rojo'};
  return {id,name:preferred[id]??paletteName.get(id)!};
}

/** Applies the deterministic defaults; explicit calendar/color corrections win. */
export function categorize(fields:Record<string,string>):Record<string,string> {
  const requested=calendarKind(fields.kind),previous=fields._categoryApplied===undefined?undefined:calendarKind(fields._categoryApplied);
  // Corrections re-run prepare with the already validated draft. Do not demand the one-shot evidence again when the
  // user only changes another field (time, color, etc.); a genuinely different kind is validated from fresh evidence.
  const kind=previous!==undefined&&requested===previous&&fields.kindEvidence===undefined
    ?previous
    :evidencedKind(requested,fields.kindEvidence,fields.title);
  const changed=previous!==undefined&&previous!==kind;
  const category=calendarCategories[kind];
  const explicitColor=!changed?resolveCalendarColor(fields.color):undefined;
  const defaultColor=category.color&&category.colorId?{name:category.color,id:category.colorId}:undefined;
  const color=explicitColor??defaultColor;
  const result:Record<string,string>={...fields,kind,calendar:changed||!fields.calendar?category.calendar:fields.calendar,...(color?{color:color.name}:{}),_categoryApplied:kind};
  delete result.kindEvidence;
  if(!color)delete result.color;
  return result;
}

export function colorId(value:string|undefined):string|undefined {return resolveCalendarColor(value)?.id;}
export const calendarColorNames=palette.map(([,name])=>name);
