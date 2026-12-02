export type SendConfirmation = (email: string, address: string, operation: string) => Promise<void>;

export function registrationMailer(env: Record<string, string>): SendConfirmation | undefined {
  const from = env.BAZIS_WEB_MAIL_FROM?.trim();
  const key = env.BAZIS_WEB_MAIL_API_KEY?.trim();
  if (!from || !key) return;

  const configured = env.BAZIS_WEB_MAIL_ENDPOINT?.trim() || 'https://api.resend.com/emails';
  const endpoint = URL.canParse(configured) ? new URL(configured) : undefined;
  const localHttp = endpoint?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  if (!endpoint || (endpoint.protocol !== 'https:' && !localHttp) || endpoint.username || endpoint.password || endpoint.hash || endpoint.search) {
    console.warn('Сайт: почтовый адрес API указан неверно. Регистрация отключена.');
    return;
  }

  return async (to, address, operation) => {
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8_000),
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Idempotency-Key': `pero-registration/${operation}` },
      body: JSON.stringify({
        from, to: [to], subject: 'Подтвердите адрес для PERO CAD',
        text: `Перейдите по ссылке, чтобы подтвердить адрес электронной почты и задать пароль для PERO CAD.\n\n${address}\n\n` +
          'Ссылка действует 30 минут. Если вы не открывали регистрацию, можно проигнорировать письмо.',
      }),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error('Почтовый сервис не принял письмо.');
  };
}
