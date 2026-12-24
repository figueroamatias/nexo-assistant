import type { Interpretation,LlmInput,LlmPort } from '../../src/assistant/contracts.js';

/**
 * Simulated Gemini for tests (T-041): answers with the output a corpus entry fixes for the phrase, and fails if the phrase
 * is not there (no silent guessing). With a fallback, phrases outside the corpus use it (non-agenda turns of old tests).
 * It counts calls: the agenda path must cost exactly one per message and a «sí» to a proposed agenda none.
 */
export class ScriptedInterpreter implements LlmPort {
  readonly inputs:LlmInput[]=[];
  constructor(private corpus:ReadonlyArray<{text:string;gemini:Interpretation}>,private fallback?:(input:LlmInput)=>Interpretation) {}
  get calls():number {return this.inputs.length;}
  async interpret(input:LlmInput):Promise<Interpretation> {
    this.inputs.push(input);
    const hit=this.corpus.find(entry=>entry.text===input.text);
    if(hit)return structuredClone(hit.gemini);
    if(this.fallback)return this.fallback(input);
    throw new Error(`scripted_llm_phrase_not_in_corpus: ${input.text}`);
  }
}
