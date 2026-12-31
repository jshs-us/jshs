// Android 앱 알림(Firebase Cloud Messaging)
import { accessToken, forgetToken, serviceAccount } from "./google.ts";

type Message = { title: string; body: string; route: string; channel: string; tag: string };

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

/** 보낸 결과를 돌려줍니다. ok / gone(앱을 지웠거나 만료된 기기) / 그 밖의 오류 문구 */
export async function sendFcm(token: string, message: Message): Promise<string> {
  const { project_id } = serviceAccount();
  const response = await fetch(`https://fcm.googleapis.com/v1/projects/${project_id}/messages:send`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${await accessToken(SCOPE)}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: {
        token,
        notification: { title: message.title, body: message.body },
        data: { route: message.route, title: message.title, body: message.body, channel: message.channel },
        android: {
          priority: "HIGH",
          ttl: "43200s",
          notification: { channel_id: message.channel, tag: message.tag },
        },
      },
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (response.ok) return "ok";
  const result = await response.json().catch(() => ({}));
  const code = result.error?.details?.find((item: { errorCode?: string }) => item.errorCode)?.errorCode || "";
  if (response.status === 401) forgetToken(SCOPE);
  if (code === "UNREGISTERED" || response.status === 404) return "gone";
  return `FCM ${response.status} ${code} ${result.error?.message || ""}`.trim();
}
