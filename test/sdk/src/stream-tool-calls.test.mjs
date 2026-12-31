// Run with: npm run build:task-loop && node --test test/sdk/src/stream-tool-calls.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { TaskLoop } from '../../../openmcp-sdk/task-loop.js';

async function collectStream(t, chunks, userModel = 'gpt-4o') {
    // The conversation timeout is not cleared on success by the task loop.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const emitter = new EventEmitter();
    const loop = new TaskLoop({ adapter: { emitter }, verbose: 0, maxEpochs: 1 });
    loop.setLlmConfig({ userModel, userToken: 'fake-test-token' });
    const content = { value: '' };
    const calls = { value: [] };
    loop.bindStreaming(content, calls);
    const storage = await loop.createStorage({ enableTools: [] });
    let finalCalls;
    loop.registerOnDone(() => {
        finalCalls = JSON.parse(JSON.stringify(calls.value));
        // The test exercises streaming through the public API without executing tools.
        loop.abort();
    });

    const emit = (command, data) => emitter.emit('message/service', { command, data });
    emitter.on('message/renderer', ({ command, data }) => {
        if (command === 'skills/load') {
            emit(command, { _id: data._id, code: 200, msg: null });
            return;
        }
        if (command === 'llm/chat/completions/abort') return;
        assert.equal(command, 'llm/chat/completions');
        for (const tool_calls of chunks) {
            emit('llm/chat/completions/chunk', {
                sessionId: data.sessionId,
                code: 200,
                msg: { chunk: { choices: [{ delta: { tool_calls } }] } }
            });
        }
        emit('llm/chat/completions/done', { sessionId: data.sessionId, code: 200 });
    });

    await loop.start(storage, 'test streaming');
    return finalCalls;
}

const startCall = (index, id, name, args) => ({
    index, id, type: 'function', function: { name, arguments: args }
});
const delta = (index, args) => ({ index, function: { arguments: args } });

test('the SDK task loop accumulates all tool-call deltas in each chunk', async (t) => {
    const finalCalls = await collectStream(t, [
        [startCall(0, 'call_0', 'first', '{"n":64'), startCall(1, 'call_1', 'second', '{"n":52')],
        [delta(0, '5234}'), delta(1, '3412}')]
    ]);
    assert.deepEqual(finalCalls, [
        { id: 'call_0', index: 0, type: 'function', function: { name: 'first', arguments: '{"n":645234}' } },
        { id: 'call_1', index: 1, type: 'function', function: { name: 'second', arguments: '{"n":523412}' } }
    ]);
});


test('coalesced fragments of the same indexed tool call retain every argument byte', async (t) => {
    const finalCalls = await collectStream(t, [
        [startCall(0, 'call_0', 'first', '{"n":64'), delta(0, '5234')],
        [delta(0, '123154623}')]
    ]);
    assert.deepEqual(finalCalls, [
        { id: 'call_0', index: 0, type: 'function', function: { name: 'first', arguments: '{"n":645234123154623}' } }
    ]);
});

test('one tool call split over separate chunks remains unchanged', async (t) => {
    const finalCalls = await collectStream(t, [
        [startCall(0, 'call_0', 'first', '{"n":64')],
        [delta(0, '5234}')]
    ]);
    assert.deepEqual(finalCalls, [
        { id: 'call_0', index: 0, type: 'function', function: { name: 'first', arguments: '{"n":645234}' } }
    ]);
});

test('the single-call provider adapter retains its existing behavior', async (t) => {
    const finalCalls = await collectStream(t, [
        [startCall(0, 'call_0', 'first', '{"n":64')],
        [delta(0, '5234}')]
    ], 'gemini-test');
    assert.deepEqual(finalCalls, [
        { id: 'call_0', index: 0, type: 'function', function: { name: 'first', arguments: '{"n":645234}' } }
    ]);
});
