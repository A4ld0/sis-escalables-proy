# Corrección de dependencias, registros y sesiones del chat en AWS

**Base comparada** · `0fce80398fac324d71a80bd149284c7870da86d1` · 28 de noviembre de 2026

Se corrigieron los tres avisos de dependencias detectados, se configuraron registros de acceso en las dos etapas de API Gateway y se retiraron las credenciales del almacenamiento de la pestaña. Esta revisión cubre los cambios de la rama `seguridad/revision-vulnerabilidades`. [Reporte de pruebas de seguridad](pruebas-de-seguridad.md)

## Correcciones aplicadas

| Hallazgo | Solución | Comprobación |
| --- | --- | --- |
| `minimatch 10.2.6` en CDK y la cadena de Angular CLI | Se actualizó `aws-cdk-lib` a `2.278.0`, que resuelve su copia empaquetada a `minimatch 11.0.9`. En las demás rutas afectadas, npm resuelve `minimatch 11.0.8`. | `npm ls` mostró ambas versiones corregidas. La auditoría completa y la de producción dejaron de señalar GHSA-g3hv-75wg-m249. [Aviso](https://github.com/isaacs/minimatch/security/advisories/GHSA-g3hv-75wg-m249) · [Versión CDK](https://github.com/aws/aws-cdk/releases/tag/v2.278.0) |
| `glob 13.0.6` en la cadena de Angular CLI | Se conservó Angular CLI `21.2.29` y se resolvió el rango afectado a `glob 14.0.2` mediante `overrides`. La rama `21.2` más reciente consultada seguía fijando `pacote 21.5.1`. | `npm ls` mostró `14.0.2` y el catálogo dejó de señalar GHSA-3g3m-2fjr-6pw4. Una comprobación adicional ejecutó descubrimiento de archivos con `glob` y carga de `minimatch` desde CommonJS. [Aviso](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4) · [Dependencias y ajustes](../package.json) |
| `esbuild 0.27.7` en desarrollo | Se cambió la dependencia raíz al rango `^0.28.1`. La corrección alcanza también a Vite `7.3.7`, que en esta versión del proyecto comparte la resolución de esbuild raíz. | El lockfile resolvió `esbuild 0.28.2` en raíz y Vite. Angular conserva su propia copia corregida `0.28.1`. Pasaron una transformación TypeScript con Vite y la compilación de Angular. [Aviso](https://github.com/advisories/GHSA-g7r4-m6w7-qqqr) · [Lockfile corregido](../package-lock.json) |
| Etapas HTTP y WebSocket sin registros de acceso | Se declararon grupos independientes de CloudWatch con retención de 30 días. El JSON registra ID, ruta, etapa, estado y correlación de integración. El formato usa estado e identificador de integración y omite mensajes libres de error, cuerpos, tickets y credenciales. | La plantilla de `Chat-dev` contiene `AccessLogSettings` en `$default` y `dev`. La comprobación confirmó destinos distintos, retención y los límites anteriores de tráfico. [Infraestructura](../infra/app.ts#L193-L223) |
| Credenciales en `sessionStorage` | La SPA conserva en campos privados de memoria los tokens de identidad y renovación que utiliza. Descarta el token de acceso recibido y elimina las credenciales antiguas al iniciar. En una recarga, un marcador sin credenciales permite intentar una sesión silenciosa con Cognito. | Cuatro pruebas del cliente cubren inicio y recarga sin persistencia, migración y sesión expirada, reautenticación y revocación, y renovación concurrente. [Sesión del cliente](../src/session.ts) · [Pruebas de sesión](../server/session.test.ts) |

## Proceso de verificación

1. Se rastrearon las copias afectadas con `npm ls` y los avisos del mantenedor. Se aplicaron las actualizaciones y ajustes de resolución al manifiesto y se regeneró el lockfile. Una instalación limpia con `npm ci` reprodujo ese árbol. [Funcionamiento de `overrides` en npm](https://docs.npmjs.com/cli/configuring-npm/package-json/#overrides)
2. Se repitió `npm audit --json --package-lock-only`. Las **18 entradas** de la auditoría completa y las **2 entradas** del conjunto de producción bajaron a **0**. Ambos comandos devolvieron código `0`.
3. Pasaron la comprobación de tipos, las 15 pruebas de regresión, la compilación de Angular, los 11 casos HTTP locales y la síntesis de `Chat-dev`. En la prueba HTTP se usaron datos sintéticos y la comprobación de registros leyó la plantilla generada. [Pruebas HTTP locales](pruebas/http-local.cjs)

```powershell
npm ci --no-audit --no-fund
npm ls glob minimatch esbuild --all
npm audit --json --package-lock-only
npm audit --omit=dev --json --package-lock-only
npm run check
npm test
npm run build
node --import tsx seguridad/pruebas/http-local.cjs
npm run synth -- --quiet -c stage=dev
```

## Validación en AWS

- Revisar que el rol regional de API Gateway pueda entregar los registros de WebSocket a CloudWatch. Verificar eventos JSON de solicitudes HTTP aceptadas y rechazadas y de conexiones WebSocket, con correlación por ID. [Registros HTTP](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-logging.html) · [Registros WebSocket](https://docs.aws.amazon.com/apigateway/latest/developerguide/websocket-api-logging.html)
- Verificar el inicio de sesión, la recarga, la revocación y la reautenticación para borrado en un entorno de pruebas. La recarga depende de la cookie válida de Managed Login de Cognito. Cuando caduca, el usuario vuelve a iniciar sesión. [Autorización de Cognito](https://docs.aws.amazon.com/cognito/latest/developerguide/authorization-endpoint.html) · [Managed Login](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-managed-login.html)
- Las credenciales en memoria siguen al alcance de código que ya se ejecute dentro de la página. Un backend que mantenga las credenciales en el servidor con cookies `HttpOnly` permitiría reducir más esa exposición. [Gestión de sesiones de OWASP](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)
