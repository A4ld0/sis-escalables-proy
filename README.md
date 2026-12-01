# Chat en AWS

Aplicación web en Angular y TypeScript con infraestructura en AWS CDK. Cognito gestiona el acceso. La SPA se sirve desde un bucket privado de S3 mediante CloudFront y WAF. API Gateway HTTP y WebSocket ejecutan funciones Lambda. DynamoDB conserva el historial. DynamoDB Streams entrega los mensajes y SQS conserva los fallos agotados y procesa solicitudes de borrado.

El [modelo de amenazas del chat](seguridad/README.md) documenta el punto de partida. El [reporte de mitigaciones del chat en AWS](seguridad/antes-y-despues.md) detalla los cambios, su verificación y los pasos de recuperación.

El [reporte de pruebas de seguridad](seguridad/pruebas-de-seguridad.md) reúne el análisis estático, las pruebas HTTP locales y la auditoría de dependencias e infraestructura.

El [reporte de correcciones](seguridad/correcciones-de-seguridad.md) compara los hallazgos con los cambios aplicados y documenta cómo se verificaron.

## Validar sin crear recursos

Requiere Node.js 22.12+ o 24, npm y una terminal en esta carpeta.

```powershell
npm ci
npm run check
npm test
npm run build
npm run synth
```

La síntesis prepara CloudFormation y empaqueta la SPA y las Lambdas. La prueba local simula un conflicto de escritura entre dos reintentos del mismo mensaje. Para iniciar Angular por separado, `npm start` sirve la SPA, pero el acceso y el chat requieren el `config.json` generado durante el despliegue y servicios disponibles en AWS.

## Desplegar más adelante

Usa una cuenta de pruebas con credenciales de AWS, permiso para crear los recursos y un nombre de entorno único por cuenta. La pila principal usa `us-east-1` para alojar también el WAF de CloudFront. El rol de CloudFormation debe poder resolver los secretos que se configuren.

Verifica que API Gateway tenga un rol regional para enviar registros de WebSocket a CloudWatch. Puedes consultar `aws apigateway get-account --region us-east-1 --profile mi-perfil --query cloudwatchRoleArn --output text`. La pila configura las etapas y sus grupos de logs. El rol regional se administra a nivel de cuenta. [Configuración de registros WebSocket en AWS](https://docs.aws.amazon.com/apigateway/latest/developerguide/websocket-api-logging.html)

```powershell
aws sts get-caller-identity --profile mi-perfil
npx cdk bootstrap aws://ID_DE_CUENTA/us-east-1 --profile mi-perfil
npm ci
npm run build
npx cdk diff -c stage=dev --profile mi-perfil
npx cdk deploy -c stage=dev --profile mi-perfil
```

Abre el valor `SiteUrl` de la salida. El sitio obtiene sus URL de API y los parámetros públicos de Cognito de `/config.json`. Conserva el mismo `stage` al actualizar. Si necesitas un prefijo de Cognito distinto, pásalo con `-c domainPrefix=prefijo-unico` desde el primer despliegue. Los recursos retenidos y la protección contra borrado requieren una decisión explícita antes de retirar un entorno.

### Entorno por desarrollador

Cada integrante despliega su propio stack con un `stage` personal (por ejemplo, `andy`) y ejecuta el frontend en su máquina contra ese stack. Cada stack tiene su propio Cognito, tablas, Lambdas y colas, así que las pruebas no afectan a `Chat-dev`. `Chat-dev` solo lo despliega GitHub Actions al integrar en `main`. Los PR se validan sin desplegar.

`-c localOrigin=http://localhost:4200` agrega ese origen a las URL de retorno de Cognito y al CORS de la API HTTP, y publica la salida `LocalConfig`. La opción se rechaza con `stage=dev`. Pásala en cada despliegue del stack personal: si la omites, CloudFormation retira el origen local.

```powershell
npm ci
npm run build
npx cdk deploy Chat-andy -c stage=andy -c localOrigin=http://localhost:4200 --outputs-file cdk-outputs.json --profile mi-perfil
npm run start:local -- andy
```

`start:local` lee la salida `LocalConfig` de `Chat-andy`, genera `local/config.json` y arranca Angular en el host y el puerto de `localOrigin`. Si falta la salida del `stage` solicitado o el puerto está ocupado, el comando falla. Puedes usar `npm run config:local -- andy` para generar el archivo por separado. Cada copia del repositorio usa un solo `local/config.json`. Detén Angular antes de cambiar de `stage` en esa copia.

Los cambios del frontend se recargan sin volver a desplegar. Si cambias `server/` o `infra/`, repite el comando de despliegue del stack personal. `local/` y `cdk-outputs.json` no se versionan.

Cada stack personal incluye su WAF, con costo mensual fijo. No habilites `-c redis=true` en stacks personales porque crea dos NAT Gateways. Para pausar el sitio publicado, usa `SitePaused=true` como se describe abajo. Cognito y las API siguen disponibles para el frontend local. `cdk destroy` conserva las tablas de DynamoDB y el grupo de usuarios de Cognito porque tienen retención y protección contra borrado. Para eliminarlos, desactiva la protección y bórralos desde la consola o la CLI de AWS.

La cuenta usada necesita el rol regional de CloudWatch para API Gateway descrito arriba. Sin él, el despliegue falla al crear la etapa WebSocket con `CloudWatch Logs role ARN must be set in account settings`.

### Pausar el sitio

`SitePaused=true` desactiva la distribución de CloudFront y retira su ACL de WAF. CloudFormation conserva el valor en despliegues posteriores. Para volver a habilitar el sitio y restaurar su WAF, usa el mismo perfil y entorno del despliegue original.

```powershell
npx cdk deploy Chat-dev -c stage=dev --parameters Chat-dev:SitePaused=false --profile mi-perfil
```

### Inicio de sesión federado

Configura las aplicaciones en cada proveedor y registra la URL `FederationCallback` de la salida para OAuth. Para el proveedor SAML, registra la salida `SamlAcs` y usa `urn:amazon:cognito:sp:USER_POOL_ID` como identificador del proveedor de servicio. Crea los siguientes secretos JSON en Secrets Manager y pásale al CDK **sus nombres**.

| Contexto CDK | Campos del secreto |
| --- | --- |
| `GoogleSecret` | `client_id`, `client_secret` |
| `FacebookSecret` | `client_id`, `client_secret` |
| `SignInWithAppleSecret` | `client_id`, `team_id`, `key_id`, `private_key` |
| `MicrosoftSecret` | `client_id`, `client_secret`, `oidc_issuer` específico del tenant |
| `CorporateSecret` | `MetadataURL` HTTPS del IdP SAML |

Configura el proveedor para que Cognito reciba un correo y el indicador `email_verified`. Solo las cuentas verificadas pueden usar la API y aparecer en búsquedas por correo. Para Facebook y SAML, indica un atributo firmado que acredite la titularidad con `-c FacebookVerifiedEmailClaim=atributo` o `-c CorporateVerifiedEmailClaim=atributo`. Habilita los proveedores que puedan acreditar la titularidad. La aplicación identifica cada cuenta mediante su `sub` de Cognito.

### Notificaciones

- Web Push. Genera un par VAPID con `npx web-push generate-vapid-keys --json`. Guarda las claves y `subject` (por ejemplo, un contacto `mailto:`) en un secreto JSON. Pasa `-c vapidSecret=nombre-del-secreto -c vapidPublicKey=clave-publica`. Cada usuario habilita las notificaciones desde su perfil en un navegador compatible.
- Correo. Verifica en SES la dirección remitente en `us-east-1`, configura el acceso a producción si lo requiere el entorno y pasa `-c digestFrom=correo-verificado`. Cada usuario puede activar el resumen diario en su perfil.

## Comprobación funcional en AWS

| Requisito | Comprobación |
| --- | --- |
| F1 | Crea dos cuentas, verifica sus correos e inicia sesión. |
| F2 | Completa un inicio de sesión con cada proveedor habilitado. |
| F3 | Cambia nombre, avatar HTTPS y estado y comprueba que los ve la otra cuenta. |
| F4 | Busca por correo y por nombre de usuario. Envía y acepta una invitación. |
| F5–F6 | Abre un chat individual tras aceptar el contacto. Crea un grupo, añade miembros y transfiere la propiedad. Comprueba que se rechaza el miembro 101 y que un miembro nuevo solo ve mensajes de su etapa de membresía. |
| F7–F8 | Envía mensajes, abre otra sesión y pagina un historial con más de 50 mensajes. |
| F9–F10 | Comprueba el estado enviado, entregado y leído, el contador y el orden de la bandeja con dos sesiones. |
| F11–F12 | Comprueba presencia e indicador de escritura. Desconecta el navegador, encola un mensaje y vuelve a conectarlo. Abre otra sesión para verificar la recuperación. |
| F13 | Activa Web Push y correo. Cierra la pestaña con la sesión activa y verifica el aviso y el resumen. Cambia de cuenta en el mismo perfil de navegador y comprueba el aislamiento de los avisos. |
| F14 | Bloquea y desbloquea, reporta una conversación, abandona y elimina un grupo. |
| F15 | Exporta los datos, vuelve a autenticarte para solicitar el borrado y verifica en AWS el registro de solicitudes, la cola de privacidad, la eliminación en Cognito y la anonimización de los mensajes. |

## Diferencias y validaciones pendientes

- La secuencia, el mensaje y la clave de reintento se guardan en una transacción. Las conexiones se registran en DynamoDB. Agrega `-c redis=true` para habilitar ElastiCache Serverless (Valkey compatible con Redis) para presencia y el límite de eventos de escritura. La opción crea una VPC y dos NAT Gateways para las Lambdas que consultan la caché, con costos recurrentes. Si falla la caché, las Lambdas recurren a DynamoDB. La bandeja usa un índice de DynamoDB actualizado por el fan-out. El orden puede tardar en reflejar un mensaje y la actualización agrega una escritura por destinatario.
- El historial se conserva en DynamoDB para lectura, exportación y anonimización. No se configuró la ruta de archivado con Firehose, S3 y Athena.
- `-c replicaRegion=us-west-2` permite preparar una réplica global de DynamoDB. El resto de la pila se despliega en la región primaria. Falta implementar y ensayar la recuperación regional completa con Route 53 y Cognito.
- CloudWatch define alarmas para latencia de procesamiento del fan-out, atraso del stream y colas de errores. Esa latencia no mide la recepción en el cliente. Los objetivos de disponibilidad, latencia extremo a extremo, escalado, RTO/RPO, WCAG y costo requieren validación adicional. Los reportes se guardan en DynamoDB, sin una consola de moderadores.
- El WebSocket usa un ticket que se consume una sola vez. El servidor comprueba la revocación de la sesión al conectar, al recibir órdenes y antes de entregar mensajes por WebSocket. CDK limita las acciones y los patrones de acceso de las Lambdas según su función.
- El borrado anonimiza el historial activo y elimina la cuenta en segundo plano. El registro de borrados reside en una tabla independiente para reconciliar restauraciones. El [procedimiento de recuperación](seguridad/antes-y-despues.md#recuperación-de-datos) describe los pasos previos a habilitar una tabla restaurada.


