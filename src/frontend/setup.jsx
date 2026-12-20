import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, DynamicTable, Heading, Inline, Label, LinkButton, LoadingButton, Lozenge, SectionMessage, Select, Spinner, Stack, Strong,
  Text, xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { appLinks, money } from './api';

const card = xcss({ padding: 'space.200', borderColor: 'color.border', borderWidth: 'border.width', borderStyle: 'solid', borderRadius: 'border.radius.200' });

async function call(name, payload = {}) {
  const res = await invoke(name, payload);
  if (!res || !res.ok) throw new Error((res && res.error) || 'Something went wrong');
  return res.data;
}

const App = () => {
  const [setup, setSetup] = useState(null);
  const [projects, setProjects] = useState([]);
  const [project, setProject] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [error, setError] = useState(null);
  const [links, setLinks] = useState({});

  const load = async () => {
    try {
      const s = await call('setup');
      setSetup(s);
      if (!s.settings.seeded) {
        const p = await call('projects');
        setProjects(p);
        if (p.length && !project) setProject(p[0].key);
      }
    } catch (e) { setError(e.message); }
  };
  useEffect(() => { load(); appLinks().then(setLinks).catch(() => null); }, []);

  const seed = async () => {
    setBusy(true); setError(null);
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const r = await call('seed', { projectKey: project, tz });
      setMsg(r.alreadySeeded ? `The demo was already loaded in ${r.projectKey}.` : `Created ${r.count} demo changes in ${r.projectKey} (as ${r.issueType} work items) and loaded the service map.`);
      await load();
    } catch (e) { setError(e.message); }
    setBusy(false);
  };
  const reset = async () => {
    setBusy(true); setError(null);
    try { setSetup(await call('reset')); setMsg('Demo reset: original redundancy and original planned times.'); } catch (e) { setError(e.message); }
    setBusy(false);
  };
  const setK = async (groupId, k) => {
    setError(null);
    try { setSetup(await call('setGroupK', { groupId, k })); setMsg('Redundancy updated. Open the board to see the new verdicts.'); } catch (e) { setError(e.message); }
  };

  if (error && !setup) return <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>;
  if (!setup) return <Spinner label="Loading setup" />;
  const s = setup.settings;

  const groupRows = setup.groups.map((g) => {
    const opts = Array.from({ length: g.n }, (_, i) => ({ label: `${i + 1} of ${g.n}`, value: i + 1 }));
    return {
      key: g.id,
      cells: [
        { key: 'n', content: <Strong>{g.name}</Strong> },
        { key: 'm', content: <Text>{g.members.join(' | ')}</Text> },
        { key: 'k', content: <Select options={opts} value={opts.find((o) => o.value === g.k)} onChange={(o) => setK(g.id, o.value)} /> },
      ],
    };
  });
  const svcRows = setup.services.map((x) => ({ key: x.id, cells: [
    { key: 'n', content: <Text>{x.name}</Text> }, { key: 'u', content: <Text>{x.users.toLocaleString('en-US')}</Text> }, { key: 'c', content: <Text>{money(x.costPerHour)}</Text> },
  ] }));

  return (
    <Stack space="space.300">
      <Stack space="space.100">
        <Text>Last Path needs two things: each business service&apos;s dependency map with its redundancy, and the planned window of each change. Load the demo to see it work in one minute.</Text>
      </Stack>
      {msg ? <SectionMessage appearance="success"><Text>{msg}</Text></SectionMessage> : null}
      {error ? <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage> : null}
      <Box xcss={card}>
        {!s.seeded ? (
          <Stack space="space.150">
            <Heading size="small">Load the demo</Heading>
            <Text>Creates 25 change work items (labelled last-path-demo) in the project you choose, next Saturday night onward, and a fictional two-data-centre company: 45 configuration items, 19 redundancy groups, 8 business services.</Text>
            <Stack space="space.050">
              <Label labelFor="lp-project">Project for the demo changes</Label>
              <Select id="lp-project" options={projects.map((p) => ({ label: `${p.name} (${p.key})`, value: p.key }))} value={projects.filter((p) => p.key === project).map((p) => ({ label: `${p.name} (${p.key})`, value: p.key }))[0]} onChange={(o) => setProject(o.value)} />
            </Stack>
            <Inline><LoadingButton appearance="primary" isLoading={busy} onClick={seed} isDisabled={!project}>Load demo</LoadingButton></Inline>
          </Stack>
        ) : (
          <Stack space="space.150">
            <Inline space="space.100" alignBlock="center"><Lozenge appearance="success">Demo loaded</Lozenge><Text>{`${setup.changeCount} tracked changes in ${s.projectKey} · ${setup.ciCount} configuration items · times shown in ${s.tz}`}</Text></Inline>
            <Inline space="space.100">
              {links.board ? <LinkButton appearance="primary" href={links.board}>Open the change board</LinkButton> : null}
              <LoadingButton isLoading={busy} onClick={reset}>Reset demo to its starting state</LoadingButton>
            </Inline>
          </Stack>
        )}
      </Box>
      {setup.groups.length ? (
        <Stack space="space.100">
          <Heading size="small">Redundancy groups</Heading>
          <Text>How many members must be up for the group to work. Change one and every verdict is recomputed (for example, make the store web farm need only 1 of 4).</Text>
          <DynamicTable head={{ cells: ['Group', 'Members (paths)', 'Needs up'].map((h) => ({ key: h, content: h })) }} rows={groupRows} />
        </Stack>
      ) : null}
      {setup.services.length ? (
        <Stack space="space.100">
          <Heading size="small">Business services</Heading>
          <DynamicTable head={{ cells: ['Service', 'Users', 'Cost of downtime per hour'].map((h) => ({ key: h, content: h })) }} rows={svcRows} />
        </Stack>
      ) : null}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
