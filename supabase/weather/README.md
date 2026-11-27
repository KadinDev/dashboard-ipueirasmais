# Clima compartilhado de Ipueiras

Estado: implementação local; ativação no Supabase depende da sequência abaixo. Nenhum SQL é executado automaticamente pelo build da Vercel.

## Arquitetura

Uma Edge Function refresh-weather consulta a WeatherAPI e salva apenas as condições normalizadas em weather_cache. O pg_cron chama essa função a cada duas horas, usando um segredo exclusivo armazenado no Vault. O aplicativo lê a tabela via Data API com a chave pública Supabase e mantém o cache local de duas horas. Aberturas do app NÃO invocam a Edge Function ou a WeatherAPI.

O banco permite somente leitura pública do clima de Ipueiras ativa. Controle de execução e RPCs de atualização são exclusivos de service_role. A função confere x-weather-cron-secret antes de qualquer chamada ao banco/provedor. verify_jwt=false é intencional: não exige JWT de usuário, mas exige o segredo do cron no handler.

Claim atômico evita chamadas sobrepostas. Lease expira em cinco minutos se um processo morrer. Falha mantém os dados anteriores e impõe dez minutos antes de nova tentativa autorizada. Sucesso protege o cache por 119 minutos, com um minuto de margem para o job de duas horas. Não há retry automático no servidor nem recuperação disparada pelo usuário. Em execução normal são 12 chamadas/dia, cerca de 360 em 30 dias, mais bootstrap/testes manuais; falhas agendadas ainda contam quando chegam ao provedor. Leituras no Supabase crescem com o uso, sujeitas ao cache local.

## Ativação em etapas

1. Executar migrations/023_shared_weather_cache.sql no SQL Editor do projeto jtszchxdlbcrpqabpims. A migração é nova: não reaplicar depois de concluída. Preserva tabelas anteriores e não altera dashboard ou conteúdo publicado.
2. Executar weather/01_criar_segredo_agendamento.sql. Guardar o resultado SEM enviá-lo no chat. É o segredo exclusivo do agendamento; não é a chave da WeatherAPI ou service_role.
3. Em Edge Functions > Secrets, cadastrar WEATHERAPI_KEY com a chave WeatherAPI e WEATHER_CRON_SECRET com o resultado da etapa 2. SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY são variáveis padrão do runtime; não colocá-las no app.
4. Publicar refresh-weather. Via CLI autenticada: `npx supabase functions deploy refresh-weather --project-ref jtszchxdlbcrpqabpims` a partir da raiz do dashboard. O config.toml já contém verify_jwt=false para essa função. Alternativa pelo editor do Dashboard: criar função com esse nome, usar a versão standalone entregue no pacote de outputs e desabilitar Verify JWT para ela; o handler continuará exigindo o segredo próprio. Não usar deploy pelo git/Vercel: é outro serviço.
5. Executar migrations/024_schedule_shared_weather.sql APENAS após a função e os secrets. Ativa pg_cron/pg_net e o job específico, sem expor o segredo no texto do agendamento. O projeto precisa disponibilizar essas extensões e Vault. Se falhar, interromper e revisar o erro.
6. Executar weather/02_primeira_atualizacao.sql para preencher a primeira cópia. Retorna um ID da requisição assíncrona. Aguardar alguns segundos e executar weather/03_verificar.sql: deve existir uma linha de clima, last_success_at preenchido, job ativo e permissões públicas de escrita/controle como false. Uma segunda invocação imediata deve retornar skipped nos logs, sem nova chamada ao provedor.
7. Validar a Home do app. O cache local anterior pode permanecer até completar duas horas; novas instalações leem a tabela imediatamente. Não limpar todo o cache apenas para esse teste. Para testes dirigidos, invalidar somente weather.
8. Depois de validado o servidor, remover EXPO_PUBLIC_WEATHER_API_KEY do EAS/CI e de qualquer ambiente mobile. A implementação já não a referencia. Rotacionar a chave antiga no painel WeatherAPI e atualizar somente WEATHERAPI_KEY no servidor; testar novamente. Builds antigos com a chave embutida não podem ser apagados remotamente. Não publicar o app novo antes de haver cache inicial válido no servidor.

## Verificação e operação

- HTTP 401 sem o header secreto é esperado e não consome a WeatherAPI.
- HTTP 200 updated indica gravação; 200 skipped indica cache recente/lease/cooldown; 503 indica configuração, rede, resposta ou banco com falha. Examinar last_attempt_at/last_success_at e logs da função. Nunca colar secrets ou URLs com a chave em relatórios.
- Acompanhar cron.job_run_details para execução SQL e os logs Edge para o resultado do HTTP. Sucesso do job pg_net significa enfileiramento, não entrega ou gravação garantida. net._http_response pode ser consultada pelo request_id para diagnóstico, sem exportar headers privados.
- O app mantém o último resultado e mostra Último dado salvo se ele envelhecer ou se estiver offline. Sem cache no banco/aparelho, mostra indisponibilidade e não consulta a WeatherAPI como fallback.
- weather/04_pausar_agendamento.sql para somente este cron. O último dado continua disponível. Não apagar tabela/funcões para reverter uma falha temporária.
- As migrations 023 e 024 devem ser aplicadas separadamente na ativação manual. Não usar db push sobre o banco já existente sem reconciliar o histórico das migrations antigas.

## Testes locais

- `node --test supabase/functions/refresh-weather/handler.test.ts` (Node com suporte a TypeScript).
- weather_cache.test.mjs executa a migration 023 em PostgreSQL WASM/PGlite, sem acessar produção. Instalar @electric-sql/pglite numa pasta separada e apontar WEATHER_VALIDATION_DIR para ela.
- Checagem TypeScript do handler puro e testes simulados não certificam secrets ou deploy online. Fazer as verificações da etapa 6.

Referências: https://supabase.com/docs/guides/functions/schedule-functions e https://supabase.com/docs/guides/functions/auth
