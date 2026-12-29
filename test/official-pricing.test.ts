import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pricingCache from '../data/official-pricing.json' with { type: 'json' };
import {
  attachOfficialPricing,
  attachSessionPricing,
  calculateCost,
  calculateOfficialCost,
  loadPricing,
  OFFICIAL_PRICE_TABLE,
  resolveOfficialPricing,
  serializeOfficialPricingModels,
  validateOfficialPricingRefresh
} from '../src/pricing.ts';

test('calculates official cost from supplied pricing data', () => {
  const pricingData = {
    models: [{
      provider: 'Fixture Provider',
      model: 'fixture-standard',
      aliases: ['fixture-standard', 'fixture-standard-alias'],
      priced: true,
      ratesPerMTok: {
        input: 2,
        cachedInput: 0.25,
        cacheWrite5m: 2.5,
        cacheWrite1h: 2.5,
        output: 4
      },
      sourceProvider: 'Fixture Provider'
    }, {
      provider: 'anthropic',
      model: 'fixture-anthropic',
      aliases: ['fixture-anthropic'],
      priced: true,
      ratesPerMTok: {
        input: 1,
        cachedInput: 0.1,
        cacheWrite5m: 3,
        cacheWrite1h: 6,
        output: 5
      },
      sourceProvider: 'anthropic'
    }]
  };
  const standard = calculateOfficialCost('fixture-standard-alias', {
    input: 2_000_000,
    cacheRead: 500_000,
    cacheWrite: 250_000,
    output: 3_000_000
  }, { pricingData });
  const anthropicHour = calculateOfficialCost('fixture-anthropic', {
    cacheWrite: 1_000_000
  }, { pricingData, anthropicCacheWriteTtl: '1h' });
  const attached = attachOfficialPricing({
    model: 'fixture-standard',
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cacheReadTokens: 500_000,
    cachedInputTokens: 500_000
  }, 'fixture-standard', null, pricingData);

  assert.equal(standard.priced, true);
  assert.equal(standard.provider, 'Fixture Provider');
  assert.equal(standard.resolvedModel, 'fixture-standard');
  assert.equal(standard.totalUSD, 16.75);
  assert.equal(anthropicHour.totalUSD, 6);
  assert.equal(attached.costUSD, 6.25);
  assert.equal(attached.pricingStatus, 'priced');
});

test('recognizes refreshed OpenAI GPT-5.6 models and aliases', () => {
  const sol = calculateOfficialCost('openai/gpt-5.6-sol', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    cacheWrite: 1_000_000,
    output: 1_000_000
  });
  const terra = calculateOfficialCost('gpt-5-6-terra', {
    input: 1_000_000,
    output: 1_000_000
  });
  const luna = calculateOfficialCost('gpt-5.6-luna', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    cacheWrite: 1_000_000,
    output: 1_000_000
  });

  assert.equal(sol.priced, true);
  assert.equal(sol.provider, 'openai');
  assert.equal(sol.resolvedModel, 'gpt-5.6-sol');
  assert.equal(terra.priced, true);
  assert.equal(terra.resolvedModel, 'gpt-5.6-terra');
  assert.equal(luna.priced, true);
  assert.equal(luna.resolvedModel, 'gpt-5.6-luna');
});

test('calculates the official GPT-6 Astra API rate', () => {
  const astra = calculateOfficialCost('openai/gpt-6-astra', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    cacheWrite: 1_000_000,
    output: 1_000_000
  });

  assert.equal(astra.priced, true);
  assert.equal(astra.resolvedModel, 'gpt-6-astra');
  assert.equal(astra.totalUSD, 73.5);
});

test('recognizes refreshed OpenAI GPT-6 Sol family models and aliases', () => {
  const sol = calculateOfficialCost('openai/gpt-6-sol', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    cacheWrite: 1_000_000,
    output: 1_000_000
  });
  const sol61 = calculateOfficialCost('gpt-6-1-sol', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    cacheWrite: 1_000_000,
    output: 1_000_000
  });
  const terra61 = calculateOfficialCost('gpt-6-1-terra', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    cacheWrite: 1_000_000,
    output: 1_000_000
  });
  const luna = calculateOfficialCost('gpt-6-luna', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    cacheWrite: 1_000_000,
    output: 1_000_000
  });

  assert.equal(sol.priced, true);
  assert.equal(sol.provider, 'openai');
  assert.equal(sol.resolvedModel, 'gpt-6-sol');
  assert.equal(sol.totalUSD, 14.7);
  assert.equal(sol61.priced, true);
  assert.equal(sol61.resolvedModel, 'gpt-6.1-sol');
  assert.equal(sol61.totalUSD, 14.6);
  assert.equal(terra61.priced, true);
  assert.equal(terra61.resolvedModel, 'gpt-6.1-terra');
  assert.equal(terra61.totalUSD, 7.3);
  assert.equal(luna.priced, true);
  assert.equal(luna.resolvedModel, 'gpt-6-luna');
  assert.equal(luna.totalUSD, 0.735);
});

test('calculates the official GPT-6.2 Astra and Sol API rates', () => {
  const astra = calculateOfficialCost('gpt-6-2-astra', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    cacheWrite: 1_000_000,
    output: 1_000_000
  });
  const sol = calculateOfficialCost('gpt-6.2-sol', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    cacheWrite: 1_000_000,
    output: 1_000_000
  });

  assert.equal(astra.priced, true);
  assert.equal(astra.provider, 'openai');
  assert.equal(astra.resolvedModel, 'gpt-6.2-astra');
  assert.equal(astra.totalUSD, 58.4);
  assert.equal(sol.priced, true);
  assert.equal(sol.resolvedModel, 'gpt-6.2-sol');
  assert.equal(sol.totalUSD, 14.6);
});

test('calculates the official GPT-6.3 Astra API rate', () => {
  const tokens = { input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000, output: 1_000_000 };
  const cost = calculateOfficialCost('gpt-6-3-astra', tokens);

  assert.equal(cost.priced, true);
  assert.equal(cost.provider, 'openai');
  assert.equal(cost.resolvedModel, 'gpt-6.3-astra');
  assert.deepEqual(cost.ratesPerMTok, { input: 8, cachedInput: 0.4, cacheWrite: 10, output: 40 });
  assert.equal(cost.totalUSD, 58.4);
  assert.equal(calculateOfficialCost('gpt-6.3-astra-wm', tokens).resolvedModel, 'gpt-6.3-astra');
});

test('prices WorkBuddy space-bunny and Claude Sonnet 5.5', () => {
  const bunny = calculateOfficialCost('space-bunny', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  }, { provider: 'WorkBuddy' });
  const bunnyAlias = calculateOfficialCost('space-bunny-alpha', { input: 1_000_000, output: 1_000_000 });
  const sonnet55 = calculateOfficialCost('claude-sonnet-5.5', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    cacheWrite: 1_000_000,
    output: 1_000_000
  });

  assert.equal(bunny.priced, true);
  assert.equal(bunny.provider, 'WorkBuddy');
  assert.equal(bunny.resolvedModel, 'space-bunny');
  assert.equal(bunny.totalUSD, 0);
  assert.equal(bunnyAlias.resolvedModel, 'space-bunny');
  assert.equal(sonnet55.priced, true);
  assert.equal(sonnet55.resolvedModel, 'claude-sonnet-5-5');
  assert.equal(sonnet55.totalUSD, 14.6);
  const haiku55 = calculateOfficialCost('claude-haiku-5.5', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    cacheWrite: 1_000_000,
    output: 1_000_000
  });
  assert.equal(haiku55.priced, true);
  assert.equal(haiku55.resolvedModel, 'claude-haiku-5-5');
  assert.equal(haiku55.totalUSD, 0.735);
});

test('keeps normalized official pricing aliases unique', () => {
  for (const rate of OFFICIAL_PRICE_TABLE) {
    assert.equal(new Set(rate.aliases).size, rate.aliases.length, rate.model);
  }
});

test('bundled pricing table passes refresh validation', () => {
  assert.doesNotThrow(() => validateOfficialPricingRefresh(serializeOfficialPricingModels()));
});

test('bundled pricing cache matches the built-in table', () => {
  const cachedByKey = new Map(pricingCache.models.map(model => [`${model.provider}::${model.model}`, model]));

  assert.equal(pricingCache.models.length, OFFICIAL_PRICE_TABLE.length);
  for (const rate of OFFICIAL_PRICE_TABLE) {
    const cached = cachedByKey.get(`${rate.provider}::${rate.model}`);
    assert.ok(cached, rate.model);
    assert.equal(cached.priced, rate.priced, rate.model);
    assert.deepEqual(cached.aliases, rate.aliases, rate.model);
    assert.deepEqual(cached.ratesPerMTok, rate.ratesPerMTok, rate.model);
    assert.deepEqual(cached.officialRatesPerMTok, rate.officialRatesPerMTok, rate.model);
  }
});

test('rejects invalid pricing refresh data', () => {
  const baseline = [{
    provider: 'Fixture Provider',
    model: 'fixture-cny',
    aliases: ['fixture-cny'],
    priced: true,
    unavailableReason: null,
    ratesPerMTok: {
      input: 1,
      cachedInput: 0.25,
      cacheWrite5m: 1,
      cacheWrite1h: 1,
      output: 2
    },
    source: null,
    note: null
  }];
  const refreshed = [{
    provider: 'Fixture Provider',
    model: 'fixture-cny',
    aliases: ['fixture-cny'],
    priced: true,
    ratesPerMTok: {
      input: 1,
      cachedInput: 0.25,
      cacheWrite5m: 1,
      cacheWrite1h: 1,
      output: 2
    },
    officialRatesPerMTok: {
      currency: 'CNY',
      unit: '1M tokens',
      ratesPerMTok: {
        input: 7,
        cachedInput: 1.75,
        cacheWrite5m: 7,
        cacheWrite1h: 7,
        output: 14
      },
      exchangeRate: 7
    }
  }];

  assert.doesNotThrow(() => validateOfficialPricingRefresh(refreshed, baseline));
  assert.throws(() => validateOfficialPricingRefresh([{
    ...refreshed[0],
    ratesPerMTok: { ...refreshed[0].ratesPerMTok, output: 3 }
  }], baseline), /inconsistent CNY conversion/);
  assert.throws(() => validateOfficialPricingRefresh([{
    ...refreshed[0],
    aliases: ['fixture-cny', 'fixture-cny']
  }], baseline), /invalid aliases/);
  assert.throws(() => validateOfficialPricingRefresh([{
    ...refreshed[0],
    ratesPerMTok: { ...refreshed[0].ratesPerMTok, input: -1 }
  }], baseline), /invalid input rate/);
  assert.doesNotThrow(() => validateOfficialPricingRefresh([{
    ...refreshed[0],
    model: 'fixture-newly-priced',
    aliases: ['fixture-newly-priced']
  }], [{
    ...baseline[0],
    model: 'fixture-newly-priced',
    aliases: ['fixture-newly-priced'],
    priced: false,
    unavailableReason: 'No published rate.',
    ratesPerMTok: null
  }]));
  assert.throws(() => validateOfficialPricingRefresh([], baseline), /model count changed/);
});

test('calculates Gemini API USD price from official rates', () => {
  for (const model of [
    'google/gemini-3.5-flash',
    'gemini-3.1-flash-lite',
    'gemini-3.1-pro-preview-customtools',
    'gemini-2.5-flash',
    'google/gemini-2.5-pro',
    'gemini-2.5-pro-long-context'
  ]) {
    const cost = calculateOfficialCost(model, {
      input: 1_000_000,
      cacheRead: 1_000_000,
      output: 1_000_000
    });
    assert.equal(cost.priced, true, model);
    assert.equal(cost.provider, 'Gemini', model);
  }
});

test('keeps historical DeepSeek V4 Flash pricing separate from V4.1 Flash', () => {
  const cost = calculateOfficialCost('DeepSeek V4.1 Flash', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  });
  const retired = calculateOfficialCost('deepseek-v4-flash-0731', { input: 1_000_000 });
  const economy = calculateOfficialCost('deepseek-v4-1-flash-economy', { input: 1_000_000, output: 1_000_000 });

  assert.equal(cost.priced, true);
  assert.equal(cost.provider, 'deepseek');
  assert.equal(cost.resolvedModel, 'deepseek-flash');
  assert.equal(cost.totalUSD, 1.506);
  assert.equal(economy.resolvedModel, 'deepseek-flash');
  assert.equal(economy.totalUSD, 1.5);
  assert.equal(retired.resolvedModel, 'deepseek-v4-flash');
  assert.equal(retired.totalUSD, 0.14);
});

test('prices GLM-5.3 and GLM-5.3-Flash from current official RMB rates', () => {
  const glm53 = calculateOfficialCost('glm-5.3', {
    input: 1_000_000,
    output: 1_000_000
  });
  const flash = calculateOfficialCost('GLM-5.3-Flash', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  });
  const rate = OFFICIAL_PRICE_TABLE.find(item => item.model === 'glm-5.3');
  const flashRate = OFFICIAL_PRICE_TABLE.find(item => item.model === 'glm-5.3-flash');

  assert.ok(rate?.officialRatesPerMTok);
  assert.ok(flashRate?.officialRatesPerMTok);
  assert.equal(glm53.priced, true);
  assert.equal(glm53.provider, 'Zhipu GLM');
  assert.equal(glm53.resolvedModel, 'glm-5.3');
  assert.equal(flash.priced, true);
  assert.equal(flash.resolvedModel, 'glm-5.3-flash');
  assert.equal(flash.model, 'glm-5.3-flash');
  assert.equal(calculateOfficialCost('glm-99-1-flash', {}).model, 'glm-99.1-flash');
  assert.equal(rate.officialRatesPerMTok.currency, 'CNY');

  const exchangeRate = Number(rate.officialRatesPerMTok.exchangeRate);
  const inputRate = Number(rate.officialRatesPerMTok.ratesPerMTok.input);
  const outputRate = Number(rate.officialRatesPerMTok.ratesPerMTok.output);
  const flashRates = flashRate.officialRatesPerMTok.ratesPerMTok;
  assert.ok(Number.isFinite(exchangeRate) && exchangeRate > 0);
  assert.ok(Number.isFinite(inputRate) && Number.isFinite(outputRate));
  assert.ok(Math.abs(glm53.totalUSD - (inputRate + outputRate) / exchangeRate) < 1e-12);
  assert.ok(Math.abs(flash.totalUSD - (
    flashRates.input + flashRates.cachedInput + flashRates.output
  ) / flashRate.officialRatesPerMTok.exchangeRate) < 1e-12);
});

test('prices Hy4 from official Tencent TokenHub rates', () => {
  const cost = calculateOfficialCost('hy4', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  });
  const alias = calculateOfficialCost('hunyuan-hy4', { input: 1_000_000 });
  const workbuddyLabel = calculateOfficialCost('hy4-free', { input: 1_000_000 });
  const rate = OFFICIAL_PRICE_TABLE.find(item => item.model === 'hy4');

  assert.ok(rate?.officialRatesPerMTok);
  assert.equal(cost.priced, true);
  assert.equal(cost.provider, 'Tencent Hunyuan');
  assert.equal(cost.resolvedModel, 'hy4');
  assert.equal(alias.resolvedModel, 'hy4');
  assert.equal(workbuddyLabel.resolvedModel, 'hy4');
  assert.equal(rate.officialRatesPerMTok.currency, 'CNY');

  const { input, cachedInput, output } = rate.officialRatesPerMTok.ratesPerMTok;
  assert.ok(Math.abs(cost.totalUSD - (
    input + cachedInput + output
  ) / rate.officialRatesPerMTok.exchangeRate) < 1e-12);
});

test('prices Hy4 Preview from official Tencent TokenHub rates', () => {
  const cost = calculateOfficialCost('Hy4 Preview', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  });
  const rate = OFFICIAL_PRICE_TABLE.find(item => item.model === 'hy4-preview');

  assert.ok(rate?.officialRatesPerMTok);
  assert.equal(cost.priced, true);
  assert.equal(cost.provider, 'Tencent Hunyuan');
  assert.equal(cost.resolvedModel, 'hy4-preview');
  assert.equal(rate.officialRatesPerMTok.currency, 'CNY');

  const { input, cachedInput, output } = rate.officialRatesPerMTok.ratesPerMTok;
  assert.ok(Math.abs(cost.totalUSD - (
    input + cachedInput + output
  ) / rate.officialRatesPerMTok.exchangeRate) < 1e-12);
});

test('prices Hy4 flash from official Tencent TokenHub rates', () => {
  const cost = calculateOfficialCost('hy4-flash', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  });
  const alias = calculateOfficialCost('hunyuan-hy-4-flash', { input: 1_000_000 });
  const rate = OFFICIAL_PRICE_TABLE.find(item => item.model === 'hy4-flash');

  assert.ok(rate?.officialRatesPerMTok);
  assert.equal(cost.priced, true);
  assert.equal(cost.provider, 'Tencent Hunyuan');
  assert.equal(cost.resolvedModel, 'hy4-flash');
  assert.equal(alias.resolvedModel, 'hy4-flash');
  assert.equal(rate.officialRatesPerMTok.currency, 'CNY');

  const { input, cachedInput, output } = rate.officialRatesPerMTok.ratesPerMTok;
  assert.ok(Math.abs(cost.totalUSD - (
    input + cachedInput + output
  ) / rate.officialRatesPerMTok.exchangeRate) < 1e-12);
});

test('prices Step-5 Preview from official StepFun RMB rates', () => {
  const cost = calculateOfficialCost('step-5-preview', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  });
  const caseVariant = calculateOfficialCost('Step-5-Preview', { input: 1_000_000 });
  const rate = OFFICIAL_PRICE_TABLE.find(item => item.model === 'step-5-preview');

  assert.ok(rate?.officialRatesPerMTok);
  assert.equal(cost.priced, true);
  assert.equal(cost.provider, 'StepFun');
  assert.equal(cost.resolvedModel, 'step-5-preview');
  assert.equal(caseVariant.resolvedModel, 'step-5-preview');
  assert.equal(rate.officialRatesPerMTok.currency, 'CNY');

  const { input, cachedInput, cacheWrite5m, output } = rate.officialRatesPerMTok.ratesPerMTok;
  assert.equal(cacheWrite5m, input);
  assert.ok(Math.abs(cost.totalUSD - (
    input + cachedInput + output
  ) / rate.officialRatesPerMTok.exchangeRate) < 1e-12);
});

test('resolves current model labels with vendor separators', () => {
  for (const [model, resolvedModel] of [
    ['GLM 5.3 Flash', 'glm-5.3-flash'],
    ['DeepSeek V4 Pro', 'deepseek-v4-pro'],
    ['Doubao Seed Evolving', 'doubao-seed-evolving'],
    ['gpt_5.6_sol', 'gpt-5.6-sol']
  ]) {
    const cost = calculateOfficialCost(model, { input: 1_000_000 });
    assert.equal(cost.priced, true, model);
    assert.equal(cost.resolvedModel, resolvedModel, model);
  }
});

test('calculates GLM-5V-Turbo price from official RMB rates', () => {
  const cost = calculateOfficialCost('GLM-5v-Turbo', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  });
  const rate = OFFICIAL_PRICE_TABLE.find(item => item.model === 'glm-5v-turbo');

  assert.ok(rate?.officialRatesPerMTok);
  assert.equal(cost.priced, true);
  assert.equal(cost.provider, 'Zhipu GLM');
  assert.equal(cost.resolvedModel, 'glm-5v-turbo');
  assert.equal(rate.officialRatesPerMTok.currency, 'CNY');
  const { input, cachedInput, output } = rate.officialRatesPerMTok.ratesPerMTok;
  assert.ok(Math.abs(cost.totalUSD - (input + cachedInput + output) / rate.officialRatesPerMTok.exchangeRate) < 1e-12);
});

test('calculates Tencent TokenHub Hy3 price from official RMB rates', () => {
  const cost = calculateOfficialCost('hunyuan-hy3', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  }, { pricingData: pricingCache });
  const rate = pricingCache.models.find(item => item.model === 'hy3');

  assert.ok(rate?.officialRatesPerMTok);
  assert.equal(cost.priced, true);
  assert.equal(cost.provider, 'Tencent Hunyuan');
  assert.equal(cost.resolvedModel, 'hy3');
  assert.equal(rate.officialRatesPerMTok.currency, 'CNY');
  const { input, cachedInput, output } = rate.officialRatesPerMTok.ratesPerMTok;
  assert.ok(Math.abs(cost.totalUSD - (input + cachedInput + output) / rate.officialRatesPerMTok.exchangeRate) < 1e-12);
  assert.equal(calculateOfficialCost('hy3-x', {}, { pricingData: pricingCache }).resolvedModel, 'hy3');
});

test('calculates Alibaba Cloud official prices for Qwen3.8 and MiniMax-M3', () => {
  for (const expected of [
    { model: 'qwen3.8', provider: 'Qwen' },
    { model: 'minimax-m3', provider: 'MiniMax' }
  ]) {
    const cost = calculateOfficialCost(expected.model, { input: 1_000_000, output: 1_000_000 });
    const rate = OFFICIAL_PRICE_TABLE.find(item => item.model === expected.model);

    assert.ok(rate?.officialRatesPerMTok, expected.model);
    assert.equal(cost.priced, true, expected.model);
    assert.equal(cost.provider, expected.provider, expected.model);
    assert.equal(cost.resolvedModel, expected.model, expected.model);
    assert.equal(cost.source?.provider, 'Qwen', expected.model);
    assert.equal(rate.officialRatesPerMTok.currency, 'CNY', expected.model);
    assert.ok(rate.officialRatesPerMTok.ratesPerMTok.input > 0, expected.model);
    assert.ok(rate.officialRatesPerMTok.ratesPerMTok.output > 0, expected.model);
  }
  assert.equal(resolveOfficialPricing('qwen3.8-max')?.model, 'qwen3.8');
});

test('prices MiniMax-M3.1-Flash from the official MiniMax RMB rate', () => {
  const cost = calculateOfficialCost('MiniMax-M3.1-Flash', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  });
  const rate = OFFICIAL_PRICE_TABLE.find(item => item.model === 'minimax-m3.1-flash');

  assert.ok(rate?.officialRatesPerMTok);
  assert.equal(cost.priced, true);
  assert.equal(cost.provider, 'MiniMax');
  assert.equal(cost.resolvedModel, 'minimax-m3.1-flash');
  assert.equal(rate.officialRatesPerMTok.currency, 'CNY');
  const { input, cachedInput, output } = rate.officialRatesPerMTok.ratesPerMTok;
  assert.deepEqual([input, output, cachedInput], [1, 4, 0.1]);
  assert.ok(Math.abs(cost.totalUSD - (input + cachedInput + output) / rate.officialRatesPerMTok.exchangeRate) < 1e-12);
  assert.equal(calculateOfficialCost('minimax-m3-1-flash', {}).resolvedModel, 'minimax-m3.1-flash');
});

test('attachOfficialPricing applies rate schedules when the usage date is supplied', () => {
  const row = { model: 'gpt-5.4-mini', inputTokens: 1_000_000, outputTokens: 1_000_000 };
  // gpt-5.4-mini 只有 2026-09-18 起的时间表档,不给日期会当成未定价 → 0。
  const undated = attachOfficialPricing(row, 'gpt-5.4-mini');
  const dated = attachOfficialPricing(row, 'gpt-5.4-mini', null, null, '2026-09-18');
  assert.equal(undated.costUSD, 0);
  assert.equal(dated.costUSD, 1.45);
});

test('attachSessionPricing keeps the per-event stored cost for mixed-model sessions', () => {
  const row = {
    model: 'gpt-5.4-mini',
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    // 落库成本按逐事件日期/模型累加,聚合重算会把多模型会话算成 1.45
    costUSD: 10.6
  };
  const priced = attachSessionPricing(row, 'gpt-5.4-mini', null, null, '2026-09-18');
  assert.equal(priced.costUSD, 10.6);
  assert.equal(priced.pricingStatus, 'priced');
  // 没有落库成本的导入行仍按日期价目表计算
  assert.equal(attachSessionPricing({ ...row, costUSD: 0 }, 'gpt-5.4-mini', null, null, '2026-09-18').costUSD, 1.45);
});

test('recognizes other current cross-provider model ids without inventing prices', () => {
  const cases = [
    ['gemini-3.8-flash', 'Gemini'],
    ['gemini-3.7-flash', 'Gemini'],
    ['grok-4.6', 'xai']
  ];
  for (const [model, provider] of cases) {
    const cost = calculateOfficialCost(model, { input: 1_000_000, output: 1_000_000 });
    assert.equal(cost.provider, provider, model);
    assert.equal(cost.resolvedModel, model, model);
    // 官方价同步后这些模型会转为已定价,只有未定价时才要求零成本
    if (!cost.priced) assert.equal(cost.totalUSD, 0, model);
  }
});

test('keeps cached official provenance when a pricing page is temporarily unavailable', () => {
  const byModel = new Map(pricingCache.models.map(row => [row.model, row]));
  for (const model of ['grok-4.5', 'claude-fable-5', 'claude-opus-5']) {
    assert.match(byModel.get(model).pricingFetchStatus, /^(official-page|cached-official-page)$/);
  }
  for (const model of ['gemini-3.5-flash', 'gemini-3.1-pro-preview']) {
    assert.match(byModel.get(model).pricingFetchStatus, /^(official-page|fallback-parse-error|cached-fallback-parse-error)$/);
  }
});

test('calculates Kimi API USD price from official RMB rates', () => {
  for (const model of ['kimi-k3', 'kimi-k2.7-code']) {
    const cost = calculateOfficialCost(model, {
      input: 1_000_000,
      cacheRead: 1_000_000,
      output: 1_000_000
    });
    assert.equal(cost.priced, true, model);
    assert.equal(cost.provider, 'Kimi', model);
  }
  const light = calculateOfficialCost('moonshotai/kimi-k2.5', {
    input: 1_000_000,
    output: 1_000_000
  });

  assert.equal(calculateOfficialCost('kimi-k2-7-code', { input: 1_000_000 }).resolvedModel, 'kimi-k2.7-code');
  assert.equal(calculateOfficialCost('kimi/kimi-k2-5', { input: 1_000_000 }).provider, 'Kimi');
  assert.equal(light.priced, true);
});

test('prices Kimi K3 from the corrected K3-series column order and recognizes K2.8 Preview as unpriced', () => {
  // 官方 K3 表列序:缓存写入5m | 缓存写入1h | 输入命中 | 输入未命中 | 输出。
  const rate = OFFICIAL_PRICE_TABLE.find(item => item.model === 'kimi-k3');
  assert.ok(rate?.officialRatesPerMTok);
  assert.deepEqual(rate.officialRatesPerMTok.ratesPerMTok, {
    input: 20,
    cachedInput: 2,
    cacheWrite5m: 20,
    cacheWrite1h: 40,
    output: 100
  });
  assert.deepEqual(rate.ratesPerMTok, {
    input: 20 / rate.officialRatesPerMTok.exchangeRate,
    cachedInput: 2 / rate.officialRatesPerMTok.exchangeRate,
    cacheWrite5m: 20 / rate.officialRatesPerMTok.exchangeRate,
    cacheWrite1h: 40 / rate.officialRatesPerMTok.exchangeRate,
    output: 100 / rate.officialRatesPerMTok.exchangeRate
  });

  const cost = calculateOfficialCost('kimi-k3', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  });
  assert.equal(cost.priced, true);
  assert.ok(Math.abs(cost.totalUSD - (20 + 2 + 100) / rate.officialRatesPerMTok.exchangeRate) < 1e-12);

  // K2.8 Preview 仅经 Kimi Code 会员(kimi-for-coding)提供,官方无独立按量价,识别但不计费。
  const preview = calculateOfficialCost('kimi-k2.8-preview', { input: 1_000_000 });
  assert.equal(preview.resolvedModel, 'kimi-k2.8-preview');
  assert.equal(preview.provider, 'Kimi');
  assert.equal(preview.priced, false);
  assert.equal(calculateOfficialCost('kimi-k2-8-preview', { input: 1_000_000 }).resolvedModel, 'kimi-k2.8-preview');
});

test('prices Kimi K3.1 Pro and Highspeed from official CNY rates', () => {
  // 官方 K3.1 表:标准 ¥13/¥68/命中1.3/写5m 13/写1h 26;高速 ¥26/¥136/命中1.3/写5m 26/写1h 52
  for (const [model, rates] of [
    ['kimi-k3.1-pro', { input: 13, cachedInput: 1.3, cacheWrite5m: 13, cacheWrite1h: 26, output: 68 }],
    ['kimi-k3-1-pro-highspeed', { input: 26, cachedInput: 1.3, cacheWrite5m: 26, cacheWrite1h: 52, output: 136 }]
  ] as const) {
    const rate = OFFICIAL_PRICE_TABLE.find(item => item.model === model || item.aliases?.includes(model));
    assert.ok(rate, model);
    assert.deepEqual(rate.officialRatesPerMTok?.ratesPerMTok, rates);
    const cost = calculateOfficialCost(model, {
      input: 1_000_000,
      output: 1_000_000,
      cacheRead: 1_000_000,
      cacheWrite: 1_000_000
    });
    assert.equal(cost.priced, true, model);
    const exchange = rate.officialRatesPerMTok.exchangeRate;
    const expected = (rates.input + rates.output + rates.cachedInput + rates.cacheWrite5m) / exchange;
    assert.ok(Math.abs(cost.totalUSD - expected) < 1e-9, model);
  }
});

test('calculates Qwen API USD price from official RMB rates', () => {
  const coder = calculateOfficialCost('qwen3-coder', {
    input: 1_000_000,
    output: 1_000_000
  }, { provider: 'aliyun' });
  const plus = calculateOfficialCost('tongyi/qwen3.7-plus', {
    input: 1_000_000,
    output: 1_000_000
  });

  assert.equal(coder.priced, true);
  assert.equal(coder.provider, 'Qwen');
  assert.equal(coder.resolvedModel, 'qwen3-coder-plus');
  assert.equal(plus.priced, true);
  assert.equal(plus.provider, 'Qwen');
});

test('calculates Claude prompt-cache costs', () => {
  for (const model of ['anthropic/claude-opus-5-20260728', 'claude-opus-4-7', 'anthropic/claude-sonnet-5']) {
    const cost = calculateOfficialCost(model, {
      input: 1_000_000,
      cacheWrite: 1_000_000,
      cacheRead: 1_000_000,
      output: 1_000_000
    });
    assert.equal(cost.priced, true, model);
    assert.equal(cost.provider, 'anthropic', model);
  }
  const opus5 = calculateOfficialCost('anthropic/claude-opus-5-20260728', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    cacheWrite: 1_000_000,
    output: 1_000_000
  });
  assert.equal(opus5.resolvedModel, 'claude-opus-5');
  assert.equal(opus5.totalUSD, (
    opus5.ratesPerMTok.input
    + opus5.ratesPerMTok.cachedInput
    + opus5.ratesPerMTok.cacheWrite
    + opus5.ratesPerMTok.output
  ));
});

test('prices Claude Fable 5.1 with the official cache read and write rates', () => {
  const grok = calculateOfficialCost('xai/grok-4-5', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    cacheWrite: 1_000_000,
    output: 1_000_000
  });
  const fable = calculateOfficialCost('claude-fable-5.1', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    cacheWrite: 1_000_000,
    output: 1_000_000
  });
  const fableHour = calculateOfficialCost('claude-fable-5.1', {
    cacheWrite: 1_000_000
  }, { anthropicCacheWriteTtl: '1h' });

  assert.equal(grok.priced, true);
  assert.equal(grok.provider, 'xai');
  assert.equal(grok.resolvedModel, 'grok-4.5');
  assert.equal(fable.priced, true);
  assert.equal(fable.provider, 'anthropic');
  assert.equal(fable.resolvedModel, 'claude-fable-5.1');
  assert.equal(fable.ratesPerMTok.cachedInput, 0.25);
  assert.equal(fable.ratesPerMTok.cacheWrite, 12.5);
  assert.equal(fableHour.ratesPerMTok.cacheWrite, 20);
});

test('prices Claude Fable 5.2 and Mythos 5.2 at the official launch rates', () => {
  const tokens = { input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000, output: 1_000_000 };
  const fable = calculateOfficialCost('claude-fable-5.2', tokens);
  const fableHour = calculateOfficialCost('claude-fable-5.2', {
    cacheWrite: 1_000_000
  }, { anthropicCacheWriteTtl: '1h' });
  const mythos = calculateOfficialCost('claude-mythos-5.2', tokens);

  assert.equal(fable.priced, true);
  assert.equal(fable.resolvedModel, 'claude-fable-5.2');
  assert.equal(fable.ratesPerMTok.input, 8);
  assert.equal(fable.ratesPerMTok.cachedInput, 0.2);
  assert.equal(fable.ratesPerMTok.cacheWrite, 10);
  assert.equal(fable.ratesPerMTok.output, 40);
  assert.equal(fableHour.ratesPerMTok.cacheWrite, 16);
  assert.equal(mythos.priced, true);
  assert.equal(mythos.provider, 'anthropic-mythos');
  assert.equal(mythos.ratesPerMTok.cachedInput, 8);
  assert.equal(mythos.ratesPerMTok.cacheWrite, 8);
  assert.equal(mythos.ratesPerMTok.output, 40);
});

test('prices Gemini 4 Carbon through its introductory cutoff and Hydrogen at the flat rate', () => {
  const tokens = { input: 1_000_000, output: 1_000_000 };
  const intro = calculateOfficialCost('gemini-4-carbon', tokens, { usageDate: '2026-11-20' });
  const standard = calculateOfficialCost('gemini-4-carbon', tokens, { usageDate: '2026-12-01' });
  const hydrogen = calculateOfficialCost('gemini-4-hydrogen', tokens);

  assert.equal(intro.ratesPerMTok.input, 2);
  assert.equal(intro.ratesPerMTok.cachedInput, 0.1);
  assert.equal(intro.ratesPerMTok.output, 10);
  assert.equal(standard.ratesPerMTok.input, 4);
  assert.equal(standard.ratesPerMTok.cachedInput, 0.2);
  assert.equal(standard.ratesPerMTok.output, 20);
  assert.equal(hydrogen.priced, true);
  assert.equal(hydrogen.ratesPerMTok.input, 1.5);
  assert.equal(hydrogen.ratesPerMTok.cachedInput, 0.075);
  assert.equal(hydrogen.ratesPerMTok.output, 7.5);
});

test('prices Gemini 4 Argon on the Carbon cutoff schedule and Neon at the flat rate', () => {
  const tokens = { input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 };
  const intro = calculateOfficialCost('gemini-4-argon', tokens, { usageDate: '2026-11-30' });
  const standard = calculateOfficialCost('gemini-4-argon', tokens, { usageDate: '2026-12-01' });
  const neon = calculateOfficialCost('gemini-4-neon', tokens);

  assert.equal(intro.ratesPerMTok.input, 2);
  assert.equal(intro.ratesPerMTok.cachedInput, 0.1);
  assert.equal(intro.ratesPerMTok.output, 10);
  assert.equal(standard.ratesPerMTok.input, 4);
  assert.equal(standard.ratesPerMTok.cachedInput, 0.2);
  assert.equal(standard.ratesPerMTok.output, 20);
  assert.equal(calculateOfficialCost('gemini-4-argon', tokens).ratesPerMTok.input, 2);
  assert.equal(neon.priced, true);
  assert.equal(neon.ratesPerMTok.input, 3);
  assert.equal(neon.ratesPerMTok.cachedInput, 0.15);
  assert.equal(neon.ratesPerMTok.output, 15);
});

test('prices GLM-5.4 from the official RMB rate', () => {
  const rate = OFFICIAL_PRICE_TABLE.find(item => item.model === 'glm-5.4');
  const cost = calculateOfficialCost('glm-5-4', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  });

  assert.ok(rate?.officialRatesPerMTok);
  assert.equal(rate.officialRatesPerMTok.ratesPerMTok.input, 8);
  assert.equal(rate.officialRatesPerMTok.ratesPerMTok.output, 28);
  assert.equal(rate.officialRatesPerMTok.ratesPerMTok.cachedInput, 2);
  assert.equal(cost.priced, true);
  assert.equal(cost.provider, 'Zhipu GLM');
  assert.equal(cost.resolvedModel, 'glm-5.4');
  const { input, cachedInput, output } = rate.officialRatesPerMTok.ratesPerMTok;
  assert.ok(Math.abs(cost.totalUSD - (input + cachedInput + output) / rate.officialRatesPerMTok.exchangeRate) < 1e-12);
});

test('recognizes Seedream 5.5 without inventing token prices', () => {
  const cost = calculateOfficialCost('doubao-seedream-5-5', { input: 1_000_000, output: 1_000_000 });

  assert.equal(cost.priced, false);
  assert.equal(cost.provider, 'DoubaoSeed');
  assert.equal(cost.resolvedModel, 'doubao-seedream-5.5');
  assert.equal(cost.totalUSD, 0);
});

test('prices Seedance 2.5 at the 480p/720p no-input-video token rate', () => {
  const cost = calculateOfficialCost('doubao-seedance-2.5', {
    input: 1_000_000,
    output: 1_000_000
  });
  const flash = calculateOfficialCost('doubao-seedance-2-5-flash', { output: 1_000_000 });
  const rate = OFFICIAL_PRICE_TABLE.find(item => item.model === 'doubao-seedance-2.5');
  const flashRate = OFFICIAL_PRICE_TABLE.find(item => item.model === 'doubao-seedance-2.5-flash');

  assert.ok(rate?.officialRatesPerMTok);
  assert.ok(flashRate?.officialRatesPerMTok);
  assert.equal(cost.priced, true);
  assert.equal(cost.provider, 'DoubaoSeed');
  assert.equal(cost.resolvedModel, 'doubao-seedance-2.5');
  assert.equal(flash.resolvedModel, 'doubao-seedance-2.5-flash');
  assert.equal(rate.officialRatesPerMTok.ratesPerMTok.input, 70);
  assert.equal(rate.officialRatesPerMTok.ratesPerMTok.output, 70);
  assert.equal(flashRate.officialRatesPerMTok.ratesPerMTok.input, 46);

  const { input, output } = rate.officialRatesPerMTok.ratesPerMTok;
  assert.ok(Math.abs(cost.totalUSD - (input + output) / rate.officialRatesPerMTok.exchangeRate) < 1e-12);
});

test('prices Claude Mythos 5.1 without inventing cache discounts', () => {
  const cost = calculateOfficialCost('anthropic/claude-mythos-5.1', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  });

  assert.equal(cost.priced, true);
  assert.equal(cost.resolvedModel, 'claude-mythos-5.1');
  assert.equal(cost.provider, 'anthropic');
  assert.equal(cost.source.url, 'https://www.anthropic.com/claude/mythos');
  assert.equal(cost.ratesPerMTok.cachedInput, 10);
});

test('supports official DeepSeek and Xiaomi cache-hit pricing', () => {
  const deepseek = calculateOfficialCost('deepseek-v4-pro', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  });
  const mimo = calculateOfficialCost('mimo-v2.5-pro', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  });

  assert.equal(deepseek.priced, true);
  assert.equal(deepseek.provider, 'deepseek');
  assert.equal(mimo.priced, true);
  assert.equal(mimo.provider, 'xiaomi');
});

test('does not invent prices for research-preview or unknown models', () => {
  const spark = calculateOfficialCost('gpt-5.3-codex-spark', {
    input: 1_000_000,
    output: 1_000_000
  });
  const unknown = calculateCost('made-up-model', { input: 1_000_000, output: 1_000_000 });

  assert.equal(spark.priced, false);
  assert.equal(spark.totalUSD, 0);
  assert.match(spark.reason, /research preview/);
  assert.equal(unknown, 0);
});

test('resolves dated provider aliases without falling through to shorter model names', () => {
  assert.equal(resolveOfficialPricing('openai/gpt-5.3-codex-spark').priced, false);
  assert.equal(resolveOfficialPricing('claude-opus-4.7-20260420').model, 'claude-opus-4-7');
  assert.equal(resolveOfficialPricing('GLM 5.3 Flash Plus'), null);
  assert.equal(resolveOfficialPricing('DeepSeek V4 Pro Preview'), null);
});

test('does not let a source provider hint hide explicit model provider pricing', () => {
  const glm = calculateOfficialCost('glm-5.2', {
    input: 1_000_000,
    output: 1_000_000
  }, { provider: 'anthropic' });
  const mimo = calculateOfficialCost('mimo-v2-pro', {
    input: 1_000_000,
    output: 1_000_000
  }, { provider: 'anthropic' });
  const qwen = calculateOfficialCost('qwen3-coder-plus', {
    input: 1_000_000,
    output: 1_000_000
  }, { provider: 'anthropic' });

  assert.equal(glm.priced, true);
  assert.equal(glm.provider, 'Zhipu GLM');
  assert.equal(mimo.priced, true);
  assert.equal(mimo.provider, 'xiaomi');
  assert.equal(qwen.priced, true);
  assert.equal(qwen.provider, 'Qwen');
});

test('prices current DoubaoSeed models without inventing unknown rates', () => {
  const current = calculateOfficialCost('doubao_seed_2_1_pro', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    cacheWrite: 1_000_000,
    output: 1_000_000
  }, { provider: 'DoubaoSeed' });
  const evolving = calculateOfficialCost('doubao_seed_evolving', {
    input: 1_000_000,
    output: 1_000_000
  }, { provider: 'DoubaoSeed' });
  const unknown = calculateOfficialCost('doubao-unlisted-model', {
    input: 1_000_000,
    output: 1_000_000
  }, { provider: 'DoubaoSeed' });

  assert.equal(current.priced, true);
  assert.equal(current.provider, 'DoubaoSeed');
  assert.equal(current.ratesPerMTok.cacheWrite, 0);
  assert.equal(evolving.priced, true);
  assert.equal(evolving.resolvedModel, 'doubao-seed-evolving');
  assert.equal(unknown.priced, false);
  assert.equal(unknown.totalUSD, 0);
});

test('prices gpt-image-2 and Doubao Seed 2.0 Lite from official token rates', () => {
  const image = calculateOfficialCost('gpt_image_2', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  }, { pricingData: pricingCache });
  const lite = calculateOfficialCost('doubao_seed_2_0_lite', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  }, { provider: 'DoubaoSeed', pricingData: pricingCache });

  assert.equal(image.priced, true);
  assert.equal(image.provider, 'openai');
  assert.equal(image.totalUSD, image.ratesPerMTok.input + image.ratesPerMTok.cachedInput + image.ratesPerMTok.output);
  assert.equal(lite.priced, true);
  assert.equal(lite.provider, 'DoubaoSeed');
  const cachedLite = pricingCache.models.find(model => model.model === 'doubao-seed-2.0-lite');
  assert.ok(cachedLite?.officialRatesPerMTok);
  const { exchangeRate, ratesPerMTok } = cachedLite.officialRatesPerMTok;
  assert.equal(cachedLite.officialRatesPerMTok.currency, 'CNY');
  assert.ok(ratesPerMTok.input > 0);
  assert.ok(ratesPerMTok.cachedInput > 0);
  assert.ok(ratesPerMTok.output > 0);
  assert.ok(Math.abs(lite.ratesPerMTok.input - ratesPerMTok.input / exchangeRate) < 1e-12);
  assert.ok(Math.abs(lite.ratesPerMTok.cachedInput - ratesPerMTok.cachedInput / exchangeRate) < 1e-12);
  assert.ok(Math.abs(lite.ratesPerMTok.output - ratesPerMTok.output / exchangeRate) < 1e-12);
});

test('uses official pricing cache when provided', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'token-work-pricing-'));
  const cachePath = join(dir, 'official-pricing.json');
  await writeFile(cachePath, JSON.stringify({
    mode: 'official-cache',
    verifiedAt: '2026-06-23',
    fetchedAt: '2026-06-23T00:00:00.000Z',
    models: [{
      provider: 'openai',
      model: 'gpt-5.5',
      aliases: ['gpt-5.5'],
      priced: true,
      ratesPerMTok: {
        input: 10,
        cachedInput: 1,
        cacheWrite5m: 10,
        cacheWrite1h: 10,
        output: 40
      },
      sourceProvider: 'openai'
    }, {
      provider: 'Zhipu GLM',
      model: 'glm-4.5-air',
      aliases: ['glm-4.5-air'],
      priced: true,
      ratesPerMTok: {
        input: 1,
        cachedInput: 0.2,
        cacheWrite5m: 1,
        cacheWrite1h: 1,
        output: 2
      },
      officialRatesPerMTok: {
        currency: 'CNY',
        unit: '1M tokens',
        ratesPerMTok: {
          input: 7,
          cachedInput: 1.4,
          output: 14
        },
        exchangeRate: 7
      },
      sourceProvider: 'Zhipu GLM',
      pricingFetchStatus: 'official-page'
    }]
  }), 'utf8');

  const pricingData = await loadPricing(cachePath);
  const official = calculateOfficialCost('gpt-5.5', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  }, { pricingData });

  assert.equal(pricingData.mode, 'official-cache');
  assert.equal(official.totalUSD, 51);
  assert.equal(calculateCost('gpt-5.5', { input: 1_000_000 }, pricingData), 10);
  assert.equal(calculateOfficialCost('glm-4.5-air', {
    input: 1_000_000,
    output: 1_000_000
  }, { provider: 'Zhipu GLM', pricingData }).totalUSD, 3);
});

test('prices GLM-5.3-FlashX from the official RMB rate', () => {
  const cost = calculateOfficialCost('GLM-5.3-FlashX', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    output: 1_000_000
  });
  const rate = OFFICIAL_PRICE_TABLE.find(item => item.model === 'glm-5.3-flashx');

  assert.ok(rate?.officialRatesPerMTok);
  assert.equal(cost.priced, true);
  assert.equal(cost.provider, 'Zhipu GLM');
  assert.equal(cost.resolvedModel, 'glm-5.3-flashx');
  assert.equal(rate.officialRatesPerMTok.currency, 'CNY');
  const { input, cachedInput, output } = rate.officialRatesPerMTok.ratesPerMTok;
  assert.equal(input, 2);
  assert.equal(cachedInput, 0.57);
  assert.equal(output, 7);
  assert.ok(Math.abs(cost.totalUSD - (input + cachedInput + output) / rate.officialRatesPerMTok.exchangeRate) < 1e-12);
  assert.equal(calculateOfficialCost('glm-5-3-flashx', { input: 1_000_000 }).resolvedModel, 'glm-5.3-flashx');
});

test('keeps recorded promo-period GLM-5.3-Flash costs reproducible by usage date', () => {
  const promoRates = {
    input: 0.05946333743333045,
    cachedInput: 0.017095709512082505,
    cacheWrite: 0.05946333743333045,
    output: 0.20812168101665654
  };
  const tokens = {
    input: 10523,
    cacheRead: 128704,
    output: 372
  };
  const historical = calculateOfficialCost('GLM-5.3-Flash', tokens, { usageDate: '2026-09-17' });
  const current = calculateOfficialCost('GLM-5.3-Flash', tokens, { usageDate: '2026-09-18' });
  const undated = calculateOfficialCost('GLM-5.3-Flash', tokens);

  assert.equal(historical.ratesPerMTok.cacheWrite, promoRates.cacheWrite);
  assert.equal(historical.totalUSD,
    promoRates.input * tokens.input / 1_000_000
    + promoRates.cachedInput * tokens.cacheRead / 1_000_000
    + promoRates.output * tokens.output / 1_000_000);
  assert.ok(current.totalUSD > historical.totalUSD);
  // 无日期走主价(随汇率浮动),与当期档只差汇率漂移,容差 1%
  assert.ok(Math.abs(undated.totalUSD - current.totalUSD) / current.totalUSD < 1e-2);
  // 无效日期回退主价
  assert.equal(calculateOfficialCost('GLM-5.3-Flash', tokens, { usageDate: 'unknown' }).totalUSD, undated.totalUSD);
});

test('pricing cache without a schedule inherits the built-in rate schedule', () => {
  const flashRow = pricingCache.models.find(model => model.model === 'glm-5.3-flash');
  assert.ok(flashRow?.rateSchedule?.length === 2);
  const withoutSchedule = { ...flashRow };
  delete withoutSchedule.rateSchedule;
  const tokens = { input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 };
  const historical = calculateOfficialCost('glm-5.3-flash', tokens, {
    pricingData: { models: [withoutSchedule] },
    usageDate: '2026-09-10'
  });

  assert.ok(Math.abs(historical.ratesPerMTok.input - 0.05946333743333045) < 1e-15);
  assert.ok(Math.abs(historical.ratesPerMTok.output - 0.20812168101665654) < 1e-15);
});

test('prices newly released vendor models at their official rates', () => {
  const cases = [
    ['gpt-5.4', 'openai'],
    ['gpt-5.4-nano', 'openai'],
    ['gpt-5.4-pro', 'openai'],
    ['gpt-5.5-pro', 'openai'],
    ['gpt-5.6-cyber', 'openai'],
    ['gpt-image-2.5-sunburst', 'openai'],
    ['gpt-image-2.5-flare', 'openai'],
    ['grok-4.3', 'xai'],
    ['grok-4.20-0309-reasoning', 'xai'],
    ['grok-4.20-0309-non-reasoning', 'xai'],
    ['grok-4.20-0309-multi-agent-0309', 'xai'],
    ['grok-build-0.1', 'xai'],
    ['claude-opus-4-5', 'anthropic'],
    ['claude-sonnet-4-5', 'anthropic'],
    ['gemini-3.6-flash', 'Gemini'],
    ['gemini-3.5-flash-lite', 'Gemini'],
    ['gemini-2.5-flash-lite', 'Gemini'],
    ['gemini-3.1-flash-image', 'Gemini'],
    ['gemini-3.1-flash-lite-image', 'Gemini'],
    ['gemini-3-pro-image', 'Gemini']
  ];
  for (const [model, provider] of cases) {
    const cost = calculateOfficialCost(model, { input: 1_000_000, output: 1_000_000 });
    assert.equal(cost.priced, true, model);
    assert.equal(cost.provider, provider, model);
    assert.equal(cost.resolvedModel, model, model);
    assert.ok(cost.totalUSD > 0, model);
  }
  const opus45 = calculateOfficialCost('claude-opus-4.5', {
    input: 1_000_000,
    cacheRead: 1_000_000,
    cacheWrite: 1_000_000,
    output: 1_000_000
  });
  assert.equal(opus45.ratesPerMTok.cachedInput, 0.5);
  assert.equal(opus45.ratesPerMTok.cacheWrite, 6.25);
});

test('converts new GLM vision model CNY rates to USD at the refresh exchange rate', () => {
  // 官方 CNY 原价 [0,32K) 档：glm-4.6v 1/3、glm-4.6v-flashx 0.15/1.5、glm-4.5v 2/6，USD 随刷新汇率换算
  const cnyCases: Array<[string, number, number]> = [
    ['glm-4.6v', 1, 3],
    ['glm-4.6v-flashx', 0.15, 1.5],
    ['glm-4.5v', 2, 6]
  ];
  for (const [model, inputCny, outputCny] of cnyCases) {
    const cost = calculateOfficialCost(model, { input: 1_000_000, output: 1_000_000 });
    assert.equal(cost.priced, true, model);
    assert.equal(cost.provider, 'Zhipu GLM', model);
    const row = OFFICIAL_PRICE_TABLE.find(rate => rate.model === model);
    assert.ok(row?.officialRatesPerMTok, model);
    const rate = row.officialRatesPerMTok.exchangeRate;
    assert.equal(row.officialRatesPerMTok.ratesPerMTok.input, inputCny, model);
    assert.equal(row.officialRatesPerMTok.ratesPerMTok.output, outputCny, model);
    assert.ok(Math.abs(cost.ratesPerMTok.input - inputCny / rate) < 1e-15, model);
    assert.ok(Math.abs(cost.ratesPerMTok.output - outputCny / rate) < 1e-15, model);
  }
  const free = calculateOfficialCost('glm-4.6v-flash', { input: 1_000_000, output: 1_000_000 });
  assert.equal(free.priced, true);
  assert.equal(free.totalUSD, 0);
});

test('rateSchedule backfill prices previously unpriced models only from their effective date', () => {
  const tokens = { input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000, output: 1_000_000 };
  for (const model of ['gpt-5.4-mini', 'grok-4.6']) {
    const before = calculateOfficialCost(model, tokens, { usageDate: '2026-09-10' });
    assert.equal(before.priced, false, model);
    assert.equal(before.totalUSD, 0, model);
    const priced = calculateOfficialCost(model, tokens, { usageDate: '2026-09-18' });
    assert.equal(priced.priced, true, model);
    assert.ok(priced.totalUSD > 0, model);
  }
  // gpt-5.4-mini 没有可同步的官方价,无日期时仍不计费
  assert.equal(calculateOfficialCost('gpt-5.4-mini', tokens).priced, false);
  // grok-4.6 同步官方价后无日期也应按现行价计费
  const grokUndated = calculateOfficialCost('grok-4.6', tokens);
  if (grokUndated.priced) assert.ok(grokUndated.totalUSD > 0);
  const mini = calculateOfficialCost('gpt-5-4-mini', tokens, { usageDate: '2026-09-18' });
  assert.equal(mini.ratesPerMTok.input, 0.2);
  assert.equal(mini.ratesPerMTok.cachedInput, 0.02);
  assert.equal(mini.ratesPerMTok.output, 1.25);
  const grok = calculateOfficialCost('grok-4-6', tokens, { usageDate: '2026-09-18' });
  assert.equal(grok.ratesPerMTok.cachedInput, 0.5);
  for (const model of ['gemini-3.8-flash', 'gemini-3.7-flash']) {
    const cost = calculateOfficialCost(model, tokens, { usageDate: '2026-09-18' });
    assert.equal(cost.priced, true, model);
    assert.equal(cost.ratesPerMTok.input, 0.75, model);
    const standard = calculateOfficialCost(model, tokens, { usageDate: '2027-01-01' });
    assert.equal(standard.ratesPerMTok.input, 1.5, model);
  }
});

test('grok-4.5 and mythos cached-input history keeps pre-effective-date rates', () => {
  const tokens = { input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000, output: 1_000_000 };
  const grokHistorical = calculateOfficialCost('grok-4.5', tokens, { usageDate: '2026-09-10' });
  assert.equal(grokHistorical.ratesPerMTok.cachedInput, 2);
  const grokCurrent = calculateOfficialCost('grok-4.5', tokens);
  assert.equal(grokCurrent.ratesPerMTok.cachedInput, 0.3);
  const mythosUndated = calculateOfficialCost('claude-mythos-5.1', tokens);
  assert.equal(mythosUndated.ratesPerMTok.cachedInput, 10);
  assert.equal(mythosUndated.ratesPerMTok.cacheWrite, 10);
  const mythosDated = calculateOfficialCost('claude-mythos-5.1', tokens, { usageDate: '2026-09-18' });
  assert.equal(mythosDated.ratesPerMTok.cachedInput, 0.25);
  assert.equal(mythosDated.ratesPerMTok.cacheWrite, 12.5);
  const mythos5 = calculateOfficialCost('claude-mythos-5', tokens, { usageDate: '2026-09-18' });
  assert.equal(mythos5.ratesPerMTok.cachedInput, 1);
});

test('gemini-3.6-flash switches from launch promo to standard rates on 2027-01-01', () => {
  const tokens = { input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 };
  const promo = calculateOfficialCost('gemini-3.6-flash', tokens, { usageDate: '2026-12-31' });
  assert.equal(promo.ratesPerMTok.input, 0.75);
  assert.equal(promo.ratesPerMTok.output, 3.75);
  const standard = calculateOfficialCost('gemini-3.6-flash', tokens, { usageDate: '2027-01-01' });
  assert.equal(standard.ratesPerMTok.input, 1.5);
  assert.equal(standard.ratesPerMTok.output, 7.5);
  assert.ok(standard.totalUSD > promo.totalUSD);
  assert.equal(calculateOfficialCost('gemini-3.6-flash', tokens).totalUSD, promo.totalUSD);
});

test('prices the latest Chinese vendor models at their official CNY rates', () => {
  const cnyCases: Array<[string, string, number, number, number]> = [
    // 模型, 厂商, 输入元, 输出元, 缓存命中元
    ['kimi-k3.2-flash', 'Kimi', 2, 8, 0.04],
    ['hy4.1-flash', 'Tencent Hunyuan', 0.5, 2, 0.02],
    ['qwen4-max', 'Qwen', 10, 30, 10],
    ['minimax-m4', 'MiniMax', 5, 20, 0.3],
    ['minimax-m4-highspeed', 'MiniMax', 10, 40, 0.6],
    ['step-5', 'StepFun', 7, 20, 0.7]
  ];
  for (const [model, provider, inputCny, outputCny, cachedCny] of cnyCases) {
    const cost = calculateOfficialCost(model, { input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 });
    assert.equal(cost.priced, true, model);
    assert.equal(cost.provider, provider, model);
    assert.equal(cost.resolvedModel, model, model);
    const row = OFFICIAL_PRICE_TABLE.find(rate => rate.model === model);
    assert.ok(row?.officialRatesPerMTok, model);
    const official = row.officialRatesPerMTok.ratesPerMTok;
    assert.equal(official.input, inputCny, model);
    assert.equal(official.output, outputCny, model);
    assert.equal(official.cachedInput, cachedCny, model);
    const rate = row.officialRatesPerMTok.exchangeRate;
    assert.ok(Math.abs(cost.ratesPerMTok.input - inputCny / rate) < 1e-15, model);
    assert.ok(Math.abs(cost.ratesPerMTok.output - outputCny / rate) < 1e-15, model);
  }
});

test('prices the WorkBuddy free-tier labels of the latest Tencent flash models', () => {
  const flash = calculateOfficialCost('hy4-flash-free', { input: 1_000_000 });
  const flashNew = calculateOfficialCost('hy4.1-flash-free', { input: 1_000_000 });
  const newModel = calculateOfficialCost('hy4.1-flash', { input: 1_000_000 });

  assert.equal(flash.priced, true);
  assert.equal(flash.resolvedModel, 'hy4-flash');
  assert.equal(flashNew.priced, true);
  assert.equal(flashNew.resolvedModel, 'hy4.1-flash');
  assert.equal(newModel.resolvedModel, 'hy4.1-flash');
  assert.equal(flashNew.totalUSD, newModel.totalUSD);
});

test('prices the latest overseas vendor models at their official rates', () => {
  const cases: Array<[string, string, number, number]> = [
    // 模型, 厂商, 输入美元, 输出美元
    ['claude-opus-5-6', 'anthropic', 4, 20],
    ['claude-opus-5.6', 'anthropic', 4, 20],
    ['claude-sonnet-5-6', 'anthropic', 2, 10],
    ['grok-4.7', 'xai', 2, 6],
    ['gemini-helium', 'Gemini', 1.5, 7.5],
    ['gpt-image-2.6-sunburst', 'openai', 8, 30],
    ['gpt-image-2.6-flare', 'openai', 8, 30],
    ['gpt-6.2-cyber', 'openai', 40, 200],
    ['gpt-6-cyber', 'openai', 20, 100],
    ['gpt-6-rosalind', 'openai', 10, 50],
    ['chat-latest', 'openai', 5, 30]
  ];
  for (const [model, provider, input, output] of cases) {
    const cost = calculateOfficialCost(model, { input: 1_000_000, output: 1_000_000 });
    assert.equal(cost.priced, true, model);
    assert.equal(cost.provider, provider, model);
    assert.equal(cost.ratesPerMTok.input, input, model);
    assert.equal(cost.ratesPerMTok.output, output, model);
  }
  const opus = calculateOfficialCost('claude-opus-5.6', { cacheRead: 1_000_000, cacheWrite: 1_000_000 });
  assert.equal(opus.ratesPerMTok.cachedInput, 0.2);
  assert.equal(opus.ratesPerMTok.cacheWrite, 5);
  const autoReview = calculateOfficialCost('codex-auto-review', { input: 1_000_000 });
  assert.equal(autoReview.priced, false);
  assert.equal(autoReview.totalUSD, 0);
});

test('keeps the Step 5 Preview cache-hit price on its official adjustment schedule', () => {
  const tokens = { input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 };
  const before = calculateOfficialCost('step-5-preview', tokens, { usageDate: '2026-10-13' });
  const after = calculateOfficialCost('step-5-preview', tokens, { usageDate: '2026-10-14' });
  const row = OFFICIAL_PRICE_TABLE.find(rate => rate.model === 'step-5-preview');
  assert.ok(row?.officialRatesPerMTok);
  const rate = row.officialRatesPerMTok.exchangeRate;
  assert.ok(Math.abs(before.ratesPerMTok.cachedInput - 0.35 / rate) < 1e-15);
  assert.ok(Math.abs(after.ratesPerMTok.cachedInput - 0.7 / rate) < 1e-15);
});

test('totals agree exactly with itemized costs across dates and cache lifetimes', () => {
  const previous = process.env.ANTHROPIC_CACHE_WRITE_TTL;
  try {
    for (const ttl of ['5m', '1h']) {
      process.env.ANTHROPIC_CACHE_WRITE_TTL = ttl;
      for (const model of ['claude-sonnet-4-5', 'gpt-5.4-mini', 'unknown-fixture']) {
        for (const usageDate of ['2026-09-17', '2026-09-18']) {
          const tokens = { input: 3009, output: 109, cache_read: 731, cache_write: 931, reasoning: 22 };
          const detailed = calculateOfficialCost(model, tokens, { usageDate });
          assert.equal(calculateCost(model, tokens, null, null, usageDate), detailed.totalUSD);
        }
      }
    }
  } finally {
    if (previous === undefined) delete process.env.ANTHROPIC_CACHE_WRITE_TTL;
    else process.env.ANTHROPIC_CACHE_WRITE_TTL = previous;
  }
});

test('cached model resolution still applies the requested historical tier on every call', () => {
  const old = '2026-09-17', next = '2026-09-18';
  const price = (day: string) => calculateCost('glm-5.3-flash', { input: 1000000 }, null, null, day);
  const before = price(old);
  const after = price(next);
  assert.notEqual(before, after);
  assert.equal(price(old), before);
  assert.equal(price(next), after);
  assert.equal(price('invalid'), price(''));
});

test('total-only pricing preserves the four itemized costs including cached and reasoning tokens', () => {
  for (const tokens of [
    { input: 17, output: 21, cacheRead: 32, cacheWrite: 43, reasoning: 54 },
    { input: '120', output: -5, cache_read: 71, cache_write: 9, reasoning: 7 },
    { input: Infinity, output: NaN, cacheRead: -10, reasoning: 0 }
  ]) {
    const model = 'claude-sonnet-4-5';
    const result = calculateOfficialCost(model, tokens);
    assert.ok(result.priced);
    const { input, output, cacheRead, cacheWrite, reasoning } = result.tokens;
    const rates = result.ratesPerMTok;
    assert.deepEqual(result.parts, {
      inputUSD: input * rates.input / 1_000_000,
      cachedInputUSD: cacheRead * rates.cachedInput / 1_000_000,
      cacheWriteUSD: cacheWrite * rates.cacheWrite / 1_000_000,
      outputUSD: (output + reasoning) * rates.output / 1_000_000
    });
    assert.equal(calculateCost(model, tokens), result.totalUSD);
    assert.equal(Object.values(result.parts).reduce((sum, amount) => sum + amount, 0), result.totalUSD);
  }
});
