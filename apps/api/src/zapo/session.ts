import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { q } from "../db";
import { notifyOwner } from "../notify";

export type LiveSession = {
  client: {
    connect: () => Promise<void>;
    disconnect: () => Promise<void>;
    message: {
      send: (jid: string, content: unknown) => Promise<unknown>;
    };
    status?: {
      send: (input: { content: unknown; recipients: readonly string[] }) => Promise<unknown>;
    };
    group?: {
      queryAllGroups?: () => Promise<Array<{ jid: string; subject?: string; size?: number; participants?: unknown[] }>>;
      queryGroupMetadata?: (jid: string) => Promise<{
        subject?: string;
        owner?: string;
        participants?: Array<{
          jid?: string;
          id?: string;
          isAdmin?: boolean;
          isSuperAdmin?: boolean;
          phoneNumber?: string;
          lid?: string;
        }>;
      }>;
      addParticipants?: (jid: string, participants: string[]) => Promise<Array<{ jid?: string; status?: string; code?: number }>>;
      queryInviteCode?: (jid: string) => Promise<string>;
    };
    profile?: {
      getLidsByPhoneNumbers?: (phones: string[]) => Promise<Array<{ exists?: boolean; lidJid?: string | null }>>;
    };
    getCredentials?: () => { meJid?: string; meLid?: string } | null;
    getState?: () => { connected: boolean; registered: boolean };
    auth?: { getCredentials?: () => { meJid?: string; meLid?: string } | null };
    lowlevel?: {
      query: (node: { tag: string; attrs: Record<string, string>; content?: unknown[] }, timeoutMs?: number) => Promise<{
        tag?: string;
        attrs?: Record<string, string>;
        content?: unknown;
      }>;
    };
    on: (event: string, handler: (payload: never) => void) => void;
  };
};

/**
 * Versão atual do WhatsApp Web, buscada da fonte pública e guardada por 6 h (todas as conexões usam a mesma).
 * Se a busca falhar, usa a última que deu certo; sem nenhuma, a conexão falha e tenta de novo depois (não cai
 * para a versão velha embutida, que o WhatsApp recusa).
 */
const waVersion = { value: "", at: 0, loading: null as Promise<string> | null };
export const currentWaVersion = async (): Promise<string> => {
  if (waVersion.value && Date.now() - waVersion.at < 6 * 3600 * 1000) return waVersion.value;
  if (waVersion.loading) return waVersion.loading;
  waVersion.loading = (async () => {
    try {
      const { fetchLatestWaWebVersion } = await import("zapo-js");
      const fetched = await fetchLatestWaWebVersion({ timeoutMs: 15000 });
      const value = typeof fetched === "string" ? fetched : String((fetched as { version?: unknown })?.version || "");
      if (!/^2\.\d+\.\d+/.test(value)) throw new Error(`versão inválida: ${value}`);
      waVersion.value = value;
      waVersion.at = Date.now();
      return value;
    } catch (err) {
      if (waVersion.value) return waVersion.value;
      throw err;
    } finally {
      waVersion.loading = null;
    }
  })();
  return waVersion.loading;
};

const live = new Map<number, LiveSession>();
/** Worker desligando: nenhuma sessão nova sobe (o resume roda a cada 2 s). */
let closingAll = false;
const booting = new Set<number>();
const stopping = new Set<number>();

const authDir = () => process.env.ZAPO_AUTH_DIR || join(process.cwd(), ".zapo-auth");

const setStatus = async (id: number, patch: Record<string, unknown>) => {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  const sets = keys.map((key, index) => `${key} = $${index + 2}`).join(", ");
  await q(`UPDATE whatsapp_sessions SET ${sets} WHERE id = $1`, [id, ...keys.map(key => patch[key])]);
};

/**
 * Agenda do celular (o "Meus contatos" do Status). Ela chega ao aparelho conectado pela sincronização
 * do WhatsApp, coleção critical_unblock_low. Para receber a agenda inteira de novo, esquece o estado
 * salvo dessa coleção antes de conectar: o WhatsApp então manda o retrato completo, como no pareamento.
 */
const ADDRESS_BOOK_COLLECTION = "critical_unblock_low";

const forgetAddressBookState = async (file: string) => {
  if (!existsSync(file)) return;
  // better-sqlite3 já vem com o @zapo-js/store-sqlite; sem tipos, então o import é dinâmico.
  const driver = "better-sqlite3";
  const { default: Database } = (await import(driver)) as { default: new (path: string) => { prepare: (sql: string) => { run: (...args: unknown[]) => unknown }; close: () => void } };
  const db = new Database(file);
  try {
    db.prepare("DELETE FROM appstate_collection_index_values WHERE collection = ?").run(ADDRESS_BOOK_COLLECTION);
    db.prepare("DELETE FROM appstate_collection_versions WHERE collection = ?").run(ADDRESS_BOOK_COLLECTION);
  } finally {
    db.close();
  }
};

const userOf = (jid: unknown) => String(jid || "").split("@")[0].split(":")[0];

const saveAddressBookEntry = async (whatsappId: number, event: {
  schema?: string;
  operation?: string;
  _raw?: { indexParts?: readonly string[] };
  contactAction?: { fullName?: string | null; firstName?: string | null; lidJid?: string | null; pnJid?: string | null } | null;
  lidContactAction?: { fullName?: string | null; firstName?: string | null } | null;
}) => {
  if (event.schema !== "Contact" && event.schema !== "LidContact") return;
  const jid = String(event._raw?.indexParts?.[1] || "");
  if (!jid.includes("@")) return;
  if (event.operation === "remove") {
    await q("DELETE FROM wa_address_book WHERE whatsapp_id = $1 AND jid = $2", [whatsappId, jid]);
    return;
  }
  const action = event.contactAction || event.lidContactAction || {};
  const lidJid = jid.endsWith("@lid") ? jid : (event.contactAction?.lidJid || "");
  const pnJid = jid.endsWith("@s.whatsapp.net") ? jid : (event.contactAction?.pnJid || "");
  const lid = lidJid ? `${userOf(lidJid)}@lid` : null;
  const phone = pnJid ? userOf(pnJid).replace(/\D/g, "") || null : null;
  await q(
    `INSERT INTO wa_address_book (whatsapp_id, jid, lid, phone, name, updated_at) VALUES ($1,$2,$3,$4,$5,now())
     ON CONFLICT (whatsapp_id, jid) DO UPDATE SET lid = COALESCE(EXCLUDED.lid, wa_address_book.lid), phone = COALESCE(EXCLUDED.phone, wa_address_book.phone), name = COALESCE(EXCLUDED.name, wa_address_book.name), updated_at = now()`,
    [whatsappId, jid, lid, phone, String(action.fullName || action.firstName || "").slice(0, 120) || null]
  );
};

export const getLive = (id: number) => live.get(id) ?? null;
export const liveIds = () => [...live.keys()];

export const startSession = async (row: { id: number; company_id: number; name: string }) => {
  if (closingAll) return;
  if (live.has(row.id) || booting.has(row.id) || stopping.has(row.id)) return;
  booting.add(row.id);
  try {
    const { createPinoLogger, createStore, WaClient } = await import("zapo-js");
    const { createSqliteStore } = await import("@zapo-js/store-sqlite");
    const dir = authDir();
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${row.company_id}-${row.id}.sqlite`);
    const [book] = await q<{ address_book_synced_at: string | null; reset_auth: boolean }>("SELECT address_book_synced_at, reset_auth FROM whatsapp_sessions WHERE id = $1", [row.id]);
    // Começar do zero (QR novo): apaga a sessão salva. Acontece quando o WhatsApp desconectou o aparelho
    // ou quando a pessoa pede "Conectar"/"Gerar novo QR"; com a sessão velha o WhatsApp recusaria sempre.
    if (book?.reset_auth) {
      for (const suffix of ["", "-wal", "-shm", "-journal"]) await rm(`${file}${suffix}`, { force: true });
      await setStatus(row.id, { reset_auth: false, address_book_synced_at: new Date() });
      book.address_book_synced_at = new Date().toISOString();
    }
    if (book && !book.address_book_synced_at) {
      try {
        await forgetAddressBookState(file);
      } catch (err) {
        console.error("[zapo] agenda: não limpou o estado salvo", (err as Error).message);
      }
      await setStatus(row.id, { address_book_synced_at: new Date() });
    }
    const logger = await createPinoLogger({ level: "warn", pretty: false });
    const store = createStore({
      backends: {
        sqlite: createSqliteStore({
          path: file,
          driver: "auto"
        })
      },
      providers: {
        auth: "sqlite",
        signal: "sqlite",
        preKey: "sqlite",
        session: "sqlite",
        identity: "sqlite",
        senderKey: "sqlite",
        appState: "sqlite",
        privacyToken: "sqlite",
        messages: "none",
        threads: "none",
        contacts: "none"
      }
    });
    const client = new WaClient(
      {
        store,
        sessionId: `${row.company_id}-${row.id}`,
        connectTimeoutMs: 120_000,
        nodeQueryTimeoutMs: 30_000,
        // A versão do WhatsApp Web embutida na biblioteca fica velha e o WhatsApp recusa (405 / failure_client_too_old).
        // A "recuperação" da biblioteca (recoverFromClientTooOld) reconectava depois da recusa e, a cada reinício do
        // worker, sessões salvas voltavam a pedir QR (16/11, 16/12 e 19/12/2026). Agora a versão atual é buscada ANTES
        // de conectar, então não há recusa nem recuperação.
        version: currentWaVersion,
        // Sem isto a agenda que chega no retrato completo não vira evento.
        chatEvents: { emitSnapshotMutations: true }
      },
      logger
    );
    const session = { client } as unknown as LiveSession;
    client.on("auth_qr", async (event: { qr?: string }) => {
      if (!event?.qr) return;
      const qrcode = await import("qrcode");
      const toDataURL = qrcode.toDataURL || qrcode.default?.toDataURL;
      const image = event.qr.startsWith("data:") ? event.qr : await toDataURL(event.qr, { margin: 1, width: 280 });
      await setStatus(row.id, { status: "qrcode", qr: image, qr_at: new Date(), last_error: null });
    });
    client.on("mutation", (event: unknown) => {
      void saveAddressBookEntry(row.id, event as Parameters<typeof saveAddressBookEntry>[1]).catch(err => console.error("[zapo] agenda", (err as Error).message));
    });
    client.on("auth_paired", async (event: { credentials?: { meJid?: string } }) => {
      const phone = String(event?.credentials?.meJid || "").split("@")[0].split(":")[0];
      await setStatus(row.id, { phone, qr: "" });
    });
    client.on("connection", async (event: { status?: string; reason?: string; isLogout?: boolean }) => {
      if (stopping.has(row.id)) return;
      if (event.status === "open") {
        await setStatus(row.id, { status: "connected", qr: "", qr_at: null, connected_at: new Date(), last_error: null });
        // Voltou: o aviso de desconexão desta conexão deixa de valer.
        await q("UPDATE notices SET read_at = now() WHERE company_id = $1 AND kind LIKE $2 AND read_at IS NULL", [row.company_id, `wa_down:${row.id}:%`]);
        return;
      }
      if (event.isLogout) {
        // O aparelho saiu da conexão: o robô para de publicar nela até alguém ler o QR de novo. Um aviso por dia.
        void notifyOwner(
          row.company_id,
          `wa_down:${row.id}:${new Date().toISOString().slice(0, 10)}`,
          `O WhatsApp ${row.name} desconectou`,
          `A conexão ${row.name} saiu do aparelho e o robô parou de publicar por ela. Entre em Conexões, toque em Conectar e leia o QR Code de novo.`
        ).catch(err => console.error("[zapo] aviso de desconexão", (err as Error).message));
      }
      await setStatus(row.id, event.isLogout
        ? { status: "disconnected", reset_auth: true, last_error: "O WhatsApp desconectou este aparelho. Toque em Conectar e leia o QR Code de novo." }
        : { status: "reconnecting", last_error: event.reason || null });
      if (!event.isLogout) {
        setTimeout(() => {
          client.connect().catch(err => {
            void setStatus(row.id, { status: "disconnected", last_error: String(err?.message || err).slice(0, 300) });
          });
        }, 5000);
      }
    });
    await setStatus(row.id, { status: "opening", qr: "", qr_at: null, last_error: null });
    live.set(row.id, session);
    void client.connect().catch(err => {
      live.delete(row.id);
      void setStatus(row.id, {
        status: "error",
        last_error: String((err as Error)?.message || err).slice(0, 300)
      });
    });
  } catch (err) {
    live.delete(row.id);
    await setStatus(row.id, {
      status: "error",
      last_error: String((err as Error)?.message || err).slice(0, 300)
    });
  } finally {
    booting.delete(row.id);
  }
};

/**
 * O WhatsApp às vezes cai sem avisar: o painel segue "Conectado", mas todo envio falha com
 * "client is not connected" (sem grupos, sem Status, sem trazer contatos). Esta checagem olha o
 * estado real de cada conexão pareada e, se ficar desconectada por mais de 2 minutos, reconecta
 * do zero (a sessão salva continua; não pede QR de novo).
 */
const downSince = new Map<number, number>();
export const DOWN_LIMIT_MS = 120_000;

/** Precisa reconectar? Exportada para teste. */
export const shouldRestart = (state: { connected: boolean; registered: boolean } | undefined, since: number | undefined, now: number) =>
  Boolean(state && state.registered && !state.connected && since !== undefined && now - since >= DOWN_LIMIT_MS);

export const checkLiveConnections = async () => {
  if (closingAll) return;
  for (const [id, session] of [...live.entries()]) {
    if (booting.has(id) || stopping.has(id)) continue;
    const state = session.client.getState?.();
    if (!state || state.connected || !state.registered) {
      downSince.delete(id);
      continue;
    }
    const since = downSince.get(id) ?? Date.now();
    downSince.set(id, since);
    if (!shouldRestart(state, since, Date.now())) continue;
    downSince.delete(id);
    console.warn(`[zapo] conexão ${id} caiu sem aviso; reconectando`);
    await stopSession(id);
    await new Promise(resolve => setTimeout(resolve, 2000));
    // "opening" faz o worker subir a sessão de novo na próxima volta (a cada 2 s).
    await setStatus(id, { status: "opening", last_error: "A conexão caiu e foi refeita sozinha" });
  }
};

/**
 * Desligamento do worker (update/restart): fecha cada WhatsApp com calma para gravar a sessão no disco,
 * mas sem mudar o status no banco, para a conexão subir sozinha no worker novo. Antes o worker era morto
 * no meio da gravação e o WhatsApp podia desconectar o aparelho depois do update.
 */
export const shutdownSessions = async (timeoutMs = 7000) => {
  closingAll = true;
  const ids = [...live.keys()];
  for (const id of ids) stopping.add(id);
  const closing = ids.map(id => live.get(id)?.client.disconnect().catch(() => undefined));
  await Promise.race([Promise.all(closing), new Promise(resolve => setTimeout(resolve, timeoutMs))]);
  for (const id of ids) live.delete(id);
  return ids.length;
};

export const stopSession = async (id: number) => {
  stopping.add(id);
  const session = live.get(id);
  live.delete(id);
  if (session) {
    await session.client.disconnect().catch(() => undefined);
  }
  await setStatus(id, { status: "disconnected", qr: "" });
  setTimeout(() => stopping.delete(id), 1500);
};

export const sendText = async (whatsappId: number, jid: string, text: string) => {
  const session = live.get(whatsappId);
  if (!session) throw new Error("WhatsApp desconectado");
  await session.client.message.send(jid, text);
};

export const sendImage = async (whatsappId: number, jid: string, media: Buffer, caption: string) => {
  const session = live.get(whatsappId);
  if (!session) throw new Error("WhatsApp desconectado");
  await session.client.message.send(jid, { type: "image", media, mimetype: "image/jpeg", caption });
};

/** Prévia do link montada por nós: evita o WhatsApp buscar a página e garante a foto do produto. */
export type LinkPreview = { title: string; description: string; thumbnail?: Uint8Array };

const textWithPreview = (text: string, preview?: LinkPreview) => ({
  type: "text",
  text,
  linkPreview: preview
    ? { title: preview.title, description: preview.description, ...(preview.thumbnail ? { thumbnail: { bytes: preview.thumbnail } } : {}) }
    : false
});

/** Texto com cartão de prévia do link: a imagem aparece sem anexar foto (não ocupa a memória de quem recebe). */
export const sendTextWithPreview = async (whatsappId: number, jid: string, text: string, preview?: LinkPreview) => {
  const session = live.get(whatsappId);
  if (!session) throw new Error("WhatsApp desconectado");
  await session.client.message.send(jid, textWithPreview(text, preview));
};

/** Publica no Status (status@broadcast); o WhatsApp só entrega a quem está em `recipients`. */
export const sendStatus = async (whatsappId: number, recipients: string[], media: Buffer | null, caption: string, preview?: LinkPreview) => {
  const session = live.get(whatsappId);
  if (!session) throw new Error("WhatsApp desconectado");
  if (!session.client.status?.send) throw new Error("Esta versão do zapo-js não publica Status");
  if (!recipients.length) throw new Error("Status sem destinatários: os grupos da conexão não têm participantes");
  const content = media ? { type: "image", media, mimetype: "image/jpeg", caption } : textWithPreview(caption, preview);
  await session.client.status.send({ content, recipients });
};
