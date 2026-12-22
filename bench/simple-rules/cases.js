'use strict';

const assert = require('node:assert/strict');
const { bruteForce, compileReference, minimalJoint } = require('../bruteforce');
const { pairWarnings } = require('./rules');

const MINUTE = 60_000;
const BUFFER_MIN = 30;
const POOL = { k: 1, of: ['ci:a', 'ci:b', 'ci:c'] };

const cases = [
  {
    id: 'spare-server',
    title: 'One server is enough',
    explanation: 'R3 warns about work on A and B. Server C keeps the service up and becomes the only one left. R4 is silent.',
    structure: POOL,
    items: ['a', 'b'],
    referenceState: 'no-redundancy-joint',
    singlePoints: ['c'],
    warnings: { R3: 1, R4: 0 },
  },
  {
    id: 'same-path',
    title: 'Two jobs take out the same path',
    explanation: 'A and B are both required on the first path, and C is an independent path. R3 warns when jobs touch A and B. Either job already leaves the service on C, so the pair causes no joint outage or joint loss of redundancy. R4 is silent.',
    structure: { k: 1, of: [{ all: ['ci:a', 'ci:b'] }, 'ci:c'] },
    items: ['a', 'b'],
    referenceState: 'fine',
    warnings: { R3: 1, R4: 0 },
  },
  {
    id: 'inner-group',
    title: 'The primary group fails and the fallback holds',
    explanation: 'The primary pool runs on either A or B. Work on both takes it down, so R3 and R4 warn. The service stays up through its independent fallback C, now the sole remaining path.',
    structure: { k: 1, of: ['grp:primary', 'ci:c'] },
    groups: [{ id: 'primary', k: 1, of: ['ci:a', 'ci:b'] }],
    items: ['a', 'b'],
    referenceState: 'no-redundancy-joint',
    singlePoints: ['c'],
    warnings: { R3: 1, R4: 1 },
  },
  {
    id: 'three-way',
    title: 'The third job trips the threshold',
    explanation: 'One of A, B and C is enough to run the service. All three jobs together take it down. R3 warns on all three pairs. Each pair leaves one server available, so R4 misses the outage.',
    structure: POOL,
    items: ['a', 'b', 'c'],
    referenceState: 'outage-joint',
    warnings: { R3: 3, R4: 0 },
  },
];

function runCases() {
  return cases.map(({ id, title, explanation, structure, groups = [], items, referenceState, singlePoints, warnings }) => {
    const topology = {
      cis: ['a', 'b', 'c'].map((id) => ({ id, name: id.toUpperCase() })),
      groups,
      services: [{ id: 'service', name: 'Service', structure }],
    };
    const changes = items.map((item) => ({ key: item.toUpperCase(), cis: [item], start: 0, end: MINUTE }));
    const input = { topology, changes, bufferMin: BUFFER_MIN };
    const services = compileReference(topology);
    const expected = {
      serviceId: 'service', start: 0, end: (1 + BUFFER_MIN) * MINUTE, state: referenceState,
      ...(singlePoints && { singlePoints }),
    };
    const reference = bruteForce({ ...input, services });
    assert.deepEqual(reference, [expected], id);
    const shortestCause = referenceState === 'outage-joint' ? changes.map(({ key }) => key) : null;
    if (shortestCause) {
      // Each proper subset is safe because removing even one change restores service.
      assert.ok(minimalJoint(services[0], changes), id);
    }
    const { R3, R4 } = pairWarnings(input);
    assert.equal(R3.length, warnings.R3, id);
    assert.equal(R4.length, warnings.R4, id);
    return { id, title, explanation, input, reference, shortestCause, warnings: { R3, R4 } };
  });
}

module.exports = { runCases };
