import { describe,expect,it } from 'vitest';
import { z } from 'zod';
import { interpretationSchema,interpretationWireSchema } from '../src/assistant/gemini.js';

// Production 23/12/2026: with the itinerary regex and nested array bounds, Gemini answered 400
// «too many states for serving» to every message. These tests keep the schema sent to Gemini loose
// in that branch while interpretationSchema still enforces the bounds on the reply.
const branches=(schema:unknown)=>{const s=schema as {oneOf?:unknown[];anyOf?:unknown[]};return s.oneOf??s.anyOf??[];};
const isItinerary=(b:unknown)=>JSON.stringify(b).includes('"itinerario"');

describe('schema sent to Gemini',()=>{
  it('drops regex and array bounds from the itinerary branch only',()=>{
    const wire=JSON.stringify(branches(interpretationWireSchema).find(isItinerary));
    expect(wire).toBeDefined();
    expect(wire).not.toMatch(/"pattern"|"maxItems"|"minItems"/);
    expect(wire).toMatch(/"maxLength"/);
    const full=z.toJSONSchema(interpretationSchema);
    expect(branches(interpretationWireSchema).filter(b=>!isItinerary(b))).toEqual(branches(full).filter(b=>!isItinerary(b)));
  });

  it('keeps the bounds on the reply validation',()=>{
    const day={fecha:'2027-01-05',items:[{hora:'10:00',texto:'Museo'}]};
    expect(interpretationSchema.safeParse({kind:'itinerario',ciudad:'Berlín',dias:[day]}).success).toBe(true);
    expect(interpretationSchema.safeParse({kind:'itinerario',ciudad:'Berlín',dias:[{...day,fecha:'05/01'}]}).success).toBe(false);
    expect(interpretationSchema.safeParse({kind:'itinerario',ciudad:'Berlín',dias:Array.from({length:21},()=>day)}).success).toBe(false);
  });

  it('stays within the size that Gemini accepted live (6307 bytes measured)',()=>{
    expect(JSON.stringify(interpretationWireSchema).length).toBeLessThanOrEqual(6500);
  });
});
