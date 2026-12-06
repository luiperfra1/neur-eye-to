import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockAdapter } from '../server/conversation/mock';
import { Store } from '../server/database';
import { Sessions } from '../server/sessions';
import { ManualClock } from '../server/protocol/clock';
import { loadDefinition } from '../server/protocol/definition';
import { ADAPTED_PROFILE } from '../server/protocol/interaction-config';
import { MqttTransport, readMqttConfig } from '../server/protocol/mqtt';

function setupMqttSession() {
  const store = new Store(':memory:');
  const clock = new ManualClock();
  const loaded = loadDefinition('urjc-actividad01');
  const sessions = new Sessions(store, () => new MockAdapter(), 'mock', clock, ADAPTED_PROFILE, () => loaded);
  const cfg = readMqttConfig({
    MQTT_ENABLED: 'true',
    MQTT_PROCESS_EVENTS: 'true',
    MQTT_URL: 'wss://616ba14947c64993b5bebd71bbc017be.s1.eu.hivemq.cloud:8884/mqtt',
    MQTT_TOPICS: 'neureye/vision/+',
    MQTT_STATE_TOPIC: 'neureye/assistant/state',
    MQTT_MAX_PAYLOAD_BYTES: '4096',
  });
  const mqtt = new MqttTransport(cfg);
  const publishedStates: Array<Record<string, unknown>> = [];
  const origPublish = mqtt.publishState.bind(mqtt);
  mqtt.publishState = (payload) => {
    publishedStates.push(payload);
    origPublish(payload);
  };
  sessions.attachMqtt(mqtt);
  const patient = store.savePatient(
    {
      code: 'PAT-VIS-01',
      alias: 'Paciente Visión',
      ageRange: '60–79',
      context: 'Prueba integración MQTT visión',
      observations: '',
      difficulties: [],
      adaptations: [],
    },
    'test',
  );
  return { store, clock, sessions, mqtt, patient, publishedStates };
}

const sendMqtt = (mqtt: MqttTransport, obj: unknown, topic = 'neureye/vision/events') =>
  mqtt.ingest(topic, Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8'));

test('MQTT Vision: full ENG-UAH phase walkthrough drives milestones, observations and completions', async () => {
  const { store, clock, sessions, mqtt, patient, publishedStates } = setupMqttSession();
  try {
    const ev = await sessions.start(patient.id, 'urjc-actividad01', true, 'therapist-1', 'Dra. Gómez');
    const id = ev.id;
    const state = () => sessions.protocolState(id)!;

    assert.equal(state().execution.visionMode, 'mqtt');
    assert.equal(state().current!.nodeId, 'F0.1.saludo');
    assert.equal(publishedStates.at(-1)?.phase, 'F0.1');

    // F0.1: seated posture observed; greeting + pain answered verbally
    sendMqtt(mqtt, { time: '2026-05-11T10:00:01Z', phase: 'F0.1', HAR: { action: 'sitting' }, POSE: { zone: 'initial_chair', body_position: 'sitting' } });
    await sessions.send(id, 'Bien, gracias', 'therapist-1');
    assert.equal(state().current!.nodeId, 'F0.1.dolor');
    await sessions.send(id, '1', 'therapist-1');
    assert.equal(state().current!.nodeId, 'F0.2');
    assert.equal(publishedStates.at(-1)?.phase, 'F0.2');

    // F0.2: patient does NOT look at fridge (no GE fridge) and stays silent -> noAutoRepeat skips repeating instruction AND records F0.2.b01!
    clock.advance(20_000);
    assert.equal(state().current!.nodeId, 'F0.3.dia', 'F0.2 advances on first silence without repeating instruction');
    assert.ok(
      state().execution.answers?.some((a) => a.nodeId === 'F0.2' && a.branchId === 'F0.2.b01' && a.source === 'mqtt'),
      'F0.2.b01 recorded when camera is active and patient never looked at fridge',
    );

    // F0.3: orientation + preparation explanation
    await sessions.send(id, 'lunes', 'therapist-1');
    await sessions.send(id, 'He desayunado café', 'therapist-1');
    assert.equal(state().current!.nodeId, 'F0.4.sopa');
    assert.equal(publishedStates.at(-1)?.phase, 'F0.4.1');

    // F0.4.1 & F0.4.2: soup and bread gestures complete automatically via HAR
    clock.advance(2500);
    sendMqtt(mqtt, { time: '2026-05-11T10:01:00Z', phase: 'F0.4.1', HAR: { action: 'eat_gesture' } });
    assert.equal(state().current!.nodeId, 'F0.4.pan');
    sendMqtt(mqtt, { time: '2026-05-11T10:01:10Z', phase: 'F0.4.2', HAR: { action: 'cutting_gesture' } });
    assert.equal(state().current!.nodeId, 'F0.4.explicacion');
    await sessions.send(id, 'Sí, de acuerdo', 'therapist-1');
    assert.equal(state().current!.nodeId, '1.1');

    // F1.1.1: raising 1 chair keeps waiting; raising 2nd chair completes 1.1 -> 1.2
    sendMqtt(mqtt, { phase: 'F1.1.1', HAR: { action: 'walking' }, HOI: { interaction: 'raise', object: 'chair', object_id: 'chair_1' } });
    assert.equal(state().current!.nodeId, '1.1');
    sendMqtt(mqtt, { phase: 'F1.1.1', HOI: { interaction: 'raise', object: 'chair', object_id: 'chair_2' } });
    assert.equal(state().current!.nodeId, '1.2');

    // F1.1.2: lowering 2 chairs completes 1.2 -> 1.3
    sendMqtt(mqtt, { phase: 'F1.1.2', HOI: { interaction: 'lower', object: 'chair', object_id: 'chair_1' } });
    sendMqtt(mqtt, { phase: 'F1.1.2', HOI: { interaction: 'lower', object: 'chair', object_id: 'chair_2' } });
    assert.equal(state().current!.nodeId, '1.3');

    // F1.1.3: open drawer_3 then close drawer_3 -> 2.1
    sendMqtt(mqtt, { phase: 'F1.1.3', GE: { target: 'drawer_3' }, HOI: { interaction: 'open', object: 'drawer', object_id: 'drawer_3' } });
    assert.equal(state().current!.nodeId, '1.3');
    sendMqtt(mqtt, { phase: 'F1.1.3', HOI: { interaction: 'close', object: 'drawer', object_id: 'drawer_3' } });
    assert.equal(state().current!.nodeId, '2.1');

    // F1.2.1: carry tablecloth triggers dual-task 2.2.q1..q7; spread completes motor side
    sendMqtt(mqtt, { phase: 'F1.2.1', GE: { target: 'drawer_1' }, HOI: { interaction: 'carry', object: 'tablecloth' } });
    assert.equal(state().execution.dialogueTaskId, '2.2.q1');
    sendMqtt(mqtt, { phase: 'F1.2.1', HOI: { interaction: 'spread', object: 'tablecloth' } });
    assert.equal(state().execution.motorStatus, 'completed');
    // Answer the 7 dual-task questions -> advances to 3.1
    for (const ans of ['Sí, pongo mantel', 'Sí', 'Sí', 'Sí', 'No', 'No', '2']) {
      await sessions.send(id, ans, 'therapist-1');
    }
    assert.equal(state().current!.nodeId, '3.1');

    // F1.3.1: open cabinet_2 triggers 3.1.personas; 4 plate_flat completes 3.1 -> 3.2
    sendMqtt(mqtt, { phase: 'F1.3.1', HOI: { interaction: 'open', object: 'cabinet', object_id: 'cabinet_2' } });
    assert.equal(state().execution.dialogueTaskId, '3.1.personas');
    await sessions.send(id, 'Cuatro', 'therapist-1');
    for (let i = 0; i < 4; i++) {
      sendMqtt(mqtt, { phase: 'F1.3.1', HOI: { interaction: 'place', object: 'plate_flat' } });
    }
    assert.equal(state().current!.nodeId, '3.2');

    // F1.4.1: OD count=4 plate_deep completes 3.2 -> 4.1
    sendMqtt(mqtt, { phase: 'F1.4.1', OD: { object: 'plate_deep', count: 4 } });
    assert.equal(state().current!.nodeId, '4.1');
    assert.equal(publishedStates.at(-1)?.phase, 'F1.5.1');

    // F1.5.1 + F1.5.2: open drawer_3 triggers 4.2.q1..q4 and shifts published phase to F1.5.2; OD 4×3 completes 4.1
    sendMqtt(mqtt, { phase: 'F1.5.1', HOI: { interaction: 'open', object: 'drawer', object_id: 'drawer_3' } });
    assert.equal(state().execution.dialogueTaskId, '4.2.q1');
    assert.equal(publishedStates.at(-1)?.phase, 'F1.5.2');
    sendMqtt(mqtt, { phase: 'F1.5.2', OD: { object: 'fork', count: 4 } });
    sendMqtt(mqtt, { phase: 'F1.5.2', OD: { object: 'knife', count: 4 } });
    assert.equal(state().execution.motorStatus, 'waiting');
    sendMqtt(mqtt, { phase: 'F1.5.2', OD: { object: 'spoon', count: 4 } });
    assert.equal(state().execution.motorStatus, 'completed');
    for (const ans of ['Cuchara', 'Sí', 'Sí', 'Sí']) {
      await sessions.send(id, ans, 'therapist-1');
    }
    assert.equal(state().current!.nodeId, '5.1');

    // F1.6.1: open drawer_1 then sitting -> 5.2
    sendMqtt(mqtt, { phase: 'F1.6.1', HOI: { interaction: 'open', object: 'drawer', object_id: 'drawer_1' } });
    assert.equal(state().current!.nodeId, '5.1');
    sendMqtt(mqtt, { phase: 'F1.6.1', POSE: { zone: 'initial_chair', body_position: 'sitting' } });
    assert.equal(state().current!.nodeId, '5.2');

    // F1.6.2: standing records 5.2.b02 without leaving 5.2; OD napkin=4 completes 5.2 -> 6.1
    sendMqtt(mqtt, { phase: 'F1.6.2', HAR: { action: 'standing' } });
    assert.equal(state().current!.nodeId, '5.2');
    assert.ok(state().execution.answers?.some((a) => a.branchId === '5.2.b02' && a.source === 'mqtt'));
    sendMqtt(mqtt, { phase: 'F1.6.2', HOI: { interaction: 'fold', object: 'napkin' } });
    sendMqtt(mqtt, { phase: 'F1.6.2', OD: { object: 'napkin', count: 4 } });
    assert.equal(state().current!.nodeId, '6.1');

    // F1.7.1: place 4 glasses triggers at_cabinet_2 + completes 6.1 -> 7.1 after 6.2..6.4
    for (let i = 0; i < 4; i++) {
      sendMqtt(mqtt, { phase: 'F1.7.1', HOI: { interaction: 'place', object: 'glass' } });
    }
    assert.equal(state().execution.motorStatus, 'completed');
    for (const ans of ['Sí', 'Marta', 'No']) {
      await sessions.send(id, ans, 'therapist-1');
    }
    assert.equal(state().current!.nodeId, '7.1');

    // F2.8.1: table_review + correct fork + sitting in initial_chair completes 7.1 -> F2.1
    sendMqtt(mqtt, { phase: 'F2.8.1', HAR: { action: 'table_review' }, GE: { target: 'table' } });
    sendMqtt(mqtt, { phase: 'F2.8.1', HOI: { interaction: 'correct', object: 'fork' } });
    assert.equal(state().current!.nodeId, '7.1');
    sendMqtt(mqtt, { phase: 'F2.8.1', POSE: { zone: 'initial_chair', body_position: 'sitting' } });
    assert.equal(state().current!.nodeId, 'F2.1');
  } finally {
    sessions.dispose();
    store.close();
  }
});

test('MQTT Vision: motor rescue timer triggers automatic URJC repetition on inactivity and resets on movement', async () => {
  const { store, clock, sessions, mqtt, patient } = setupMqttSession();
  try {
    const ev = await sessions.start(patient.id, 'urjc-actividad01', true, 'therapist-1', 'Dra. Gómez');
    const id = ev.id;
    const jumpNext = () => {
      const st = sessions.protocolState(id)!;
      return sessions.protocolControl(id, {
        action: 'next',
        requestId: crypto.randomUUID(),
        expectedRevision: st.execution.revision,
        expectedTaskEpoch: st.execution.taskEpoch,
        expectedVisitId: st.execution.visitId,
      });
    };
    while (sessions.protocolState(id)!.current!.nodeId !== '1.3') jumpNext();
    await new Promise((r) => setImmediate(r));
    assert.equal(sessions.protocolState(id)!.execution.status, 'waiting_observation');

    // Node 1.3 has a 90 s rescue window: movement at 60 s resets the 90 s window.
    clock.advance(60_000);
    sendMqtt(mqtt, { phase: 'F1.1.3', HAR: { action: 'walking' } });
    clock.advance(60_000);
    const repBefore = sessions.protocolState(id)!.execution.repetitionByPrompt;
    assert.equal(Object.values(repBefore).reduce((acc, r) => acc + r.automatic, 0), 0, 'movement reset the 90 s rescue timer');

    // Remaining 30 s without further activity triggers automatic rescue 1.
    clock.advance(31_000);
    const repAfter = sessions.protocolState(id)!.execution.repetitionByPrompt;
    assert.equal(Object.values(repAfter).reduce((acc, r) => acc + r.automatic, 0), 1, '90 s of inactivity triggers rescue 1');

    // Malformed, wrong-phase and oversized payloads are safely counted without side effects.
    sendMqtt(mqtt, '{not-json');
    sendMqtt(mqtt, { phase: 'F0.1', HAR: { action: 'sitting' } });
    mqtt.ingest('neureye/vision/events', Buffer.alloc(5000, 65));
    const st = mqtt.status();
    assert.equal(st.malformed, 1);
    assert.equal(st.oversized, 1);
    assert.ok(st.ignored >= 1);
  } finally {
    sessions.dispose();
    store.close();
  }
});
