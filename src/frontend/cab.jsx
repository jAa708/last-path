import React, { useEffect, useRef, useState } from 'react';
import { Box, Heading, Inline, Label, LoadingButton, SectionMessage, Select, Stack, Text, xcss } from '@forge/react';
import { call } from './api';
import { Failure, Small } from './parts';

const field = xcss({ width: '360px', maxWidth: '100%' });

const automatic = { label: 'First eligible project with a visible change', value: 'auto' };

export function CabDestination({ projects, reloadProjects, locked }) {
  const [saved, setSaved] = useState(null);
  const [project, setProject] = useState(null);
  const [type, setType] = useState(null);
  const [types, setTypes] = useState([]);
  const [pending, setPending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [done, setDone] = useState(false);
  const request = useRef(0);

  // A slow response for one project must never select a type for another.
  const chooseProject = async (id, workType = null) => {
    const ticket = ++request.current;
    setProject(id); setType(null); setTypes([]); setError(null); setDone(false);
    setPending(id !== automatic.value);
    if (id === automatic.value) return;
    try {
      const list = await call('cabTypes', { projectId: id });
      if (request.current !== ticket) return;
      setTypes(list.map((t) => ({ label: t.name, value: t.id })));
      if (workType && list.some((t) => t.id === workType)) setType(workType);
      else if (workType) setError('The saved work type is unavailable. Choose a new one.');
    } catch (e) {
      if (request.current === ticket) setError(e.message);
    } finally {
      if (request.current === ticket) setPending(false);
    }
  };
  const load = async () => {
    const ticket = ++request.current;
    setError(null);
    try {
      const choice = await call('cabDestination');
      if (request.current !== ticket) return;
      setSaved(choice);
      await chooseProject(choice.automatic ? automatic.value : choice.projectId, choice.typeId);
    } catch (e) {
      if (request.current === ticket) setError(e.message);
    }
  };
  useEffect(() => { load(); }, []);

  const auto = project === automatic.value;
  const options = [automatic, ...projects.list.map((p) => ({ value: String(p.id), label: `${p.name} (${p.key})` }))];
  const selected = options.find((o) => o.value === project);
  const unchanged = auto ? saved?.automatic : saved?.projectId === project && saved?.typeId === type;
  const disabled = locked || saving || !saved;
  const blocked = disabled || pending || unchanged || !selected || (!auto && !type);
  const save = async () => {
    if (blocked) return;
    setError(null); setSaving(true);
    try {
      setSaved(await call('saveCabDestination', {
        previous: saved.version, automatic: auto, ...(auto ? {} : { projectId: project, typeId: type }),
      }));
      setDone(true);
    } catch (e) { setError(e.message); }
    setSaving(false);
  };

  return (
    <Stack space="space.100">
      <Heading size="small">CAB pack destination</Heading>
      {saved ? (
        <Box><Text>{saved.automatic
          ? 'Last Path uses the first project with a visible tracked change where you can create work items.'
          : `CAB packs go to ${saved.projectKey} as ${saved.typeName}. If Jira cannot create one there, Last Path tells you and writes nothing.`}</Text></Box>
      ) : null}
      <Small>Packs name and link only unrestricted changes in the destination project.</Small>
      <Inline space="space.200" shouldWrap>
        <Box xcss={field}>
          <Label labelFor="lp-cab-project">Project for CAB packs</Label>
          <Select id="lp-cab-project" isSearchable options={options} value={selected || null} isDisabled={disabled || projects.status === 'loading'}
            placeholder="Choose a project" onChange={(o) => chooseProject(o.value)} />
        </Box>
        {saved && !auto ? (
          <Box xcss={field}>
            <Label labelFor="lp-cab-type">Work type for CAB packs</Label>
            <Select id="lp-cab-type" isSearchable options={types} value={types.find((o) => o.value === type) || null}
              placeholder={pending ? 'Loading work types…' : 'Choose a work type'} isDisabled={disabled || pending || !types.length}
              onChange={(o) => { setDone(false); setError(null); setType(o.value); }} />
          </Box>
        ) : null}
      </Inline>
      {projects.status === 'failed' ? <Failure title="Could not list your projects" error={projects.error} onRetry={reloadProjects} /> : null}
      {error ? <Failure error={error} onRetry={load} /> : null}
      <Inline space="space.100" alignBlock="center">
        <LoadingButton isDisabled={!!blocked} isLoading={saving} onClick={save}>Save CAB destination</LoadingButton>
      </Inline>
      {done ? <SectionMessage appearance="success"><Text>CAB destination saved.</Text></SectionMessage> : null}
    </Stack>
  );
}
