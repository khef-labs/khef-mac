import {afterEach, expect, it} from 'vitest';
import {mkdtempSync, writeFileSync, rmSync, statSync, appendFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseClaudeSession, parseCodexSession, type ResumeState} from '../../src/services/session-sync';

const directories: string[] = [];
function fixture(records: unknown[]) {
  const directory = mkdtempSync(join(tmpdir(),'session-model-settings-'));
  directories.push(directory);
  const path = join(directory,'model-settings.jsonl');
  writeFileSync(path, records.map(record => JSON.stringify(record)+'\n').join(''));
  return path;
}
afterEach(() => directories.splice(0).forEach(path => rmSync(path,{recursive:true,force:true})));

it('keeps the latest Codex model and effort separate from the most frequent model', async () => {
  const path = fixture([
    {type:'turn_context',payload:{model:'gpt-old',effort:'high'}},
    {type:'turn_context',payload:{model:'gpt-old',effort:'high'}},
    {type:'turn_context',payload:{model:'gpt-6.1-sol',effort:'medium'}},
  ]);
  const result = await parseCodexSession(path);
  expect(result.usage).toMatchObject({model:'gpt-old',currentModel:'gpt-6.1-sol',reasoningEffort:'medium'});
});

it.each(['effort','perTurnEffort'])('captures Claude %s and clears effort when the model changes without a value', async key => {
  const path = fixture([{type:'assistant',[key]:'medium',message:{model:'claude-opus-5-5',content:[]}}]);
  expect((await parseClaudeSession(path)).usage).toMatchObject({currentModel:'claude-opus-5-5',reasoningEffort:'medium'});
  appendFileSync(path,JSON.stringify({type:'assistant',message:{model:'claude-other',content:[]}})+'\n');
  expect((await parseClaudeSession(path)).usage).toMatchObject({currentModel:'claude-other',reasoningEffort:null});
});

it('captures Claude request settings before a response without treating user tool output as settings', async () => {
  const path = fixture([
    {type:'api-request',params:{model:'claude-opus-5-5',output_config:{effort:'medium'}}},
    {type:'user',message:{model:'wrong-model',content:'effort: high'}},
    {type:'assistant',effort:'low',message:{model:'<synthetic>',content:[]}},
  ]);
  expect((await parseClaudeSession(path)).usage).toMatchObject({currentModel:'claude-opus-5-5',reasoningEffort:'medium'});
});

it('does not retain effort across a Codex turn with no effort, and accepts the legacy field', async () => {
  const path = fixture([{type:'turn_context',payload:{model:'gpt-a',reasoning_effort:'low'}}]);
  expect((await parseCodexSession(path)).usage.reasoningEffort).toBe('low');
  appendFileSync(path,JSON.stringify({type:'turn_context',payload:{model:'gpt-a'}})+'\n');
  expect((await parseCodexSession(path)).usage.reasoningEffort).toBeNull();
});

it.each([parseCodexSession,parseClaudeSession])('keeps newer prior settings when overlapping tail records contain only older settings', async parse => {
  const path = fixture([
    {type:'turn_context',payload:{model:'old',effort:'low'}},
    {type:'assistant',effort:'low',message:{model:'old',content:[]}},
  ]);
  const usageFromByte = statSync(path).size;
  appendFileSync(path,JSON.stringify({type:'user',message:{content:'next prompt'}})+'\n');
  const prior = {model:'old',currentModel:'new',reasoningEffort:'high'} as ResumeState;
  expect((await parse(path,{usageFromByte,prior})).usage).toMatchObject({currentModel:'new',reasoningEffort:'high'});
});
