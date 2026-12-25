'use client';

import { useEffect, useState } from 'react';
import { Button, Card, Input, Select } from '@rnosai/ui';
import { getAccessToken } from '@/lib/auth';
import { metaAgentContentEnabled } from '@/lib/meta-agent/flags';
import { listClients, type ClientRow } from '@/lib/meta-agent/content-planning';
import {
  canManageChannels,
  connectTarget,
  disconnectConnection,
  disconnectTarget,
  listChannels,
  loadChannelCaps,
  missingPermissions,
  refreshTarget,
  registerConnection,
  type ChannelConnection,
  type ChannelTarget,
} from '@/lib/meta-agent/content-channels';
import { ConsoleApiError } from '@/lib/meta-agent/console';
import { FormField, useLoader } from './console-parts';
import { MetaAgentPageShell } from './MetaAgentPageShell';

const FLAG = 'NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED';

export function ChannelTargetDetails({
  row,
  manage,
  onRefresh,
  onDisconnect,
}: {
  row: ChannelTarget;
  manage: boolean;
  onRefresh?: () => void;
  onDisconnect?: () => void;
}) {
  return (
    <li>
      <strong>{row.display_name || row.page_id || row.ig_user_id}</strong>
      {' · '}
      {row.channel === 'ig' ? row.ig_user_id : row.page_id}
      {' · '}
      {row.account_type || 'chưa rõ loại'}
      {' · '}
      {row.login_type}
      {' · kết nối '}
      {row.connection_id}
      {' · PPA '}
      {row.ppa_status}
      {' · '}
      {row.status}
      {row.last_error_code ? ` · lỗi ${row.last_error_code}` : ''}
      {row.last_checked_at ? ` · kiểm ${row.last_checked_at}` : ''}
      <div>Quyền đã cấp: {(row.granted_permissions ?? []).join(', ') || 'chưa có'}</div>
      {missingPermissions(row).length ? <div>Thiếu quyền: {missingPermissions(row).join(', ')}</div> : null}
      {row.channel === 'fb_page' ? <div>Task Page: {(row.page_tasks ?? []).join(', ') || 'chưa có'}</div> : null}
      <div>AUD-33: {row.aud33?.clean ? 'sạch' : 'cảnh báo'}</div>
      <ul>
        {(row.aud33?.findings ?? []).map((finding) => (
          <li key={`${row.id}-${finding.reason}`}>{finding.reason}: {finding.evidence}</li>
        ))}
      </ul>
      {manage ? (
        <>
          <Button type="button" onClick={onRefresh}>Xác minh lại</Button>
          <Button type="button" onClick={onDisconnect}>Ngắt kết nối</Button>
        </>
      ) : null}
    </li>
  );
}

export function ChannelManageForms({
  manage,
  loginType,
  configId,
  token,
  channel,
  connectionId,
  pageId,
  igUserId,
  connections,
  onLoginType,
  onConfigId,
  onToken,
  onChannel,
  onConnectionId,
  onPageId,
  onIgUserId,
  onRegister,
  onConnect,
}: {
  manage: boolean;
  loginType: string;
  configId: string;
  token: string;
  channel: string;
  connectionId: string;
  pageId: string;
  igUserId: string;
  connections: ChannelConnection[];
  onLoginType: (value: string) => void;
  onConfigId: (value: string) => void;
  onToken: (value: string) => void;
  onChannel: (value: string) => void;
  onConnectionId: (value: string) => void;
  onPageId: (value: string) => void;
  onIgUserId: (value: string) => void;
  onRegister: () => void;
  onConnect: () => void;
}) {
  if (!manage) return null;
  return (
    <>
      <Card>
        <h3>Đăng ký kết nối</h3>
        <FormField id="channel-login-type" label="Loại đăng nhập">
          <Select value={loginType} onChange={(event) => onLoginType(event.target.value)}>
            <option value="unified">Unified Login</option>
            <option value="fb_login_business">Facebook Login for Business</option>
          </Select>
        </FormField>
        <FormField id="channel-config-id" label="config_id">
          <Input value={configId} onChange={(event) => onConfigId(event.target.value)} />
        </FormField>
        <FormField id="channel-token" label="Token">
          <Input type="password" autoComplete="off" value={token} onChange={(event) => onToken(event.target.value)} />
        </FormField>
        <Button type="button" onClick={onRegister}>Kết nối</Button>
      </Card>
      <Card>
        <h3>Kết nối kênh đăng</h3>
        <FormField id="channel-kind" label="Kênh">
          <Select value={channel} onChange={(event) => onChannel(event.target.value)}>
            <option value="ig">Instagram</option>
            <option value="fb_page">Facebook Page</option>
          </Select>
        </FormField>
        <FormField id="channel-connection" label="Kết nối nguồn">
          <Select value={connectionId} onChange={(event) => onConnectionId(event.target.value)}>
            <option value="">Chọn kết nối</option>
            {connections.map((row) => (
              <option key={row.id} value={row.id}>{row.login_type} · {row.id}</option>
            ))}
          </Select>
        </FormField>
        {channel === 'fb_page' ? (
          <FormField id="channel-page-id" label="page_id">
            <Input value={pageId} onChange={(event) => onPageId(event.target.value)} />
          </FormField>
        ) : (
          <FormField id="channel-ig-user-id" label="ig_user_id">
            <Input value={igUserId} onChange={(event) => onIgUserId(event.target.value)} />
          </FormField>
        )}
        <Button type="button" onClick={onConnect}>Kết nối</Button>
      </Card>
    </>
  );
}

function ChannelsBody() {
  const clients = useLoader(listClients, true, 'content-channel-clients');
  const [clientId, setClientId] = useState('');
  const [connections, setConnections] = useState<ChannelConnection[]>([]);
  const [targets, setTargets] = useState<ChannelTarget[]>([]);
  const [caps, setCaps] = useState<string[]>([]);
  const [loginType, setLoginType] = useState('unified');
  const [configId, setConfigId] = useState('');
  const [token, setToken] = useState('');
  const [channel, setChannel] = useState('ig');
  const [connectionId, setConnectionId] = useState('');
  const [pageId, setPageId] = useState('');
  const [igUserId, setIgUserId] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const manage = canManageChannels(caps);

  async function refresh() {
    const access = getAccessToken();
    if (!access) return;
    setError('');
    try {
      const me = await loadChannelCaps(access);
      setCaps(me.caps ?? []);
      const listed = await listChannels(access, clientId || undefined);
      setConnections(listed.connections ?? []);
      setTargets(listed.targets ?? []);
    } catch (caught) {
      setError(caught instanceof ConsoleApiError ? caught.code : 'content_channel_failed');
    }
  }

  useEffect(() => {
    void refresh();
  }, [clientId]);

  async function onRegister() {
    const access = getAccessToken();
    if (!access || !clientId) return;
    const secret = token;
    setToken('');
    try {
      await registerConnection(access, {
        client_id: clientId,
        login_type: loginType,
        config_id: configId || undefined,
        access_token: secret,
      });
      setDone('Đã đăng ký kết nối');
      await refresh();
    } catch (caught) {
      setError(caught instanceof ConsoleApiError ? caught.code : 'content_channel_failed');
    }
  }

  async function onConnect() {
    const access = getAccessToken();
    if (!access || !clientId || !connectionId) return;
    try {
      await connectTarget(access, {
        client_id: clientId,
        connection_id: connectionId,
        channel,
        page_id: channel === 'fb_page' ? pageId : undefined,
        ig_user_id: channel === 'ig' ? igUserId : undefined,
      });
      setDone('Đã kết nối kênh');
      await refresh();
    } catch (caught) {
      setError(caught instanceof ConsoleApiError ? caught.code : 'content_channel_failed');
    }
  }

  return (
    <div
      className="content-channels-screen"
      data-testid="content-channels-screen"
      style={{ display: 'grid', gap: 12, maxWidth: '100%', overflowWrap: 'anywhere' }}
    >
      <p>
        Instagram phải là tài khoản chuyên nghiệp (Business hoặc Creator). Instagram kết nối qua Unified Login;
        Facebook Page kết nối qua Facebook Login for Business.
      </p>
      <FormField id="channel-client" label="Khách">
        <Select value={clientId} onChange={(event) => setClientId(event.target.value)}>
          <option value="">Tất cả khách trong phạm vi</option>
          {(clients.data?.rows ?? []).map((row: ClientRow) => (
            <option key={row.id} value={row.id}>{row.name}</option>
          ))}
        </Select>
      </FormField>

      <Card>
        <h3>Kết nối đăng nhập</h3>
        <ul>
          {connections.map((row) => (
            <li key={row.id}>
              {row.login_type} · {row.config_id || 'không có config_id'} · hạn token {row.token_expires_at || 'không rõ'} · {row.status}
              {manage ? (
                <Button type="button" onClick={() => disconnectConnection(getAccessToken() || '', row.id).then(() => refresh())}>
                  Ngắt kết nối
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      </Card>

      <ChannelManageForms
        manage={manage}
        loginType={loginType}
        configId={configId}
        token={token}
        channel={channel}
        connectionId={connectionId}
        pageId={pageId}
        igUserId={igUserId}
        connections={connections}
        onLoginType={setLoginType}
        onConfigId={setConfigId}
        onToken={setToken}
        onChannel={setChannel}
        onConnectionId={setConnectionId}
        onPageId={setPageId}
        onIgUserId={setIgUserId}
        onRegister={() => void onRegister()}
        onConnect={() => void onConnect()}
      />

      <Card>
        <h3>Kênh đăng</h3>
        <ul>
          {targets.map((row) => (
            <ChannelTargetDetails
              key={row.id}
              row={row}
              manage={manage}
              onRefresh={() => refreshTarget(getAccessToken() || '', row.id).then(() => refresh())}
              onDisconnect={() => disconnectTarget(getAccessToken() || '', row.id).then(() => refresh())}
            />
          ))}
        </ul>
      </Card>
      {error ? <p role="alert">{error}</p> : null}
      {done ? <p role="status">{done}</p> : null}
    </div>
  );
}

export function ContentChannelsScreen() {
  return (
    <MetaAgentPageShell title="Kết nối kênh" featureEnabled={metaAgentContentEnabled()} featureFlagName={FLAG}>
      <ChannelsBody />
    </MetaAgentPageShell>
  );
}
