import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const ollama = await import('../src/ollama.js');

function fakeOllama() {
  const calls = { create: [], show: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const json = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/tags') {
        res.end(JSON.stringify({ models: [{ name: 'qwen3-coder:30b' }, { name: 'llama3:8b' }] }));
      } else if (req.url === '/api/show') {
        calls.show.push(json);
        const thinking = String(json.model).includes('qwen3');
        res.end(JSON.stringify({ capabilities: thinking ? ['completion', 'tools', 'thinking'] : ['completion'] }));
      } else if (req.url === '/api/create') {
        calls.create.push(json);
        res.end(JSON.stringify({ status: 'success' }));
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({
      server, calls, base: `http://127.0.0.1:${server.address().port}`,
    }));
  });
}

test('variant naming and num_predict', async () => {
  assert.equal(ollama.variantName('qwen3-coder:30b', 32768), 'lc-qwen3-coder-30b-32k');
  assert.equal(ollama.variantName('Qwen2.5 Coder 14B', 8192), 'lc-qwen2-5-coder-14b-8k');
  assert.equal(ollama.numPredict(['completion', 'thinking']), 8192);
  assert.equal(ollama.numPredict(['completion']), 4096);
});

test('ensureVariant asks /api/show then creates the variant', async () => {
  const fake = await fakeOllama();
  try {
    const thinking = await ollama.ensureVariant({ model: 'qwen3-coder:30b', base_url: fake.base }, 32768);
    assert.deepEqual(thinking, {
      variant: 'lc-qwen3-coder-30b-32k',
      numPredict: 8192,
      capabilities: ['completion', 'tools', 'thinking'],
    });
    assert.deepEqual(fake.calls.show[0], { model: 'qwen3-coder:30b' });
    assert.deepEqual(fake.calls.create[0], {
      model: 'lc-qwen3-coder-30b-32k',
      from: 'qwen3-coder:30b',
      parameters: { num_ctx: 32768, num_predict: 8192 },
      stream: false,
    });

    const plain = await ollama.ensureVariant({ model: 'llama3:8b', base_url: fake.base }, 16384);
    assert.equal(plain.variant, 'lc-llama3-8b-16k');
    assert.equal(plain.numPredict, 4096);
    assert.equal(fake.calls.create[1].parameters.num_predict, 4096);

    assert.deepEqual(await ollama.tags(fake.base), ['qwen3-coder:30b', 'llama3:8b']);
    assert.equal((await ollama.pollHealth({ base_url: fake.base })).healthy, true);
  } finally {
    fake.server.close();
  }
});

test('a machine with no Ollama is not healthy', async () => {
  const r = await ollama.pollHealth({ base_url: 'http://127.0.0.1:1' });
  assert.equal(r.healthy, false);
  assert.ok(r.error);
});
