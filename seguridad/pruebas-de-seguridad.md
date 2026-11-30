# Pruebas de seguridad del chat en AWS

**Versión evaluada** · `0fce80398fac324d71a80bd149284c7870da86d1` · 28 de noviembre de 2026

El [reporte de correcciones](correcciones-de-seguridad.md) documenta los cambios posteriores a esta evaluación y los resultados de repetir las verificaciones.

Pasaron 11 pruebas de regresión y 11 casos HTTP locales. Semgrep ejecutó 225 reglas en 18 archivos y produjo cero alertas. La auditoría de npm identificó tres avisos distintos en herramientas de compilación y síntesis. La plantilla de infraestructura de `Chat-dev` mostró una brecha de observabilidad en API Gateway. [Modelo de amenazas](README.md) · [Reporte de mitigaciones](antes-y-despues.md)

## Alcance y resultados

Las pruebas se ejecutaron en Windows con Node.js `24.13.1`, npm `11.8.0` y Semgrep CE `1.187.0`. El análisis estático cubrió `src`, `server` e `infra`. Los casos HTTP usaron un puerto efímero en `127.0.0.1`, el manejador de la aplicación y datos sintéticos. La revisión de infraestructura usó la plantilla sintetizada de `Chat-dev` con el contexto predeterminado. La comprobación de Cognito, TLS, WAF, CORS real y conexiones WebSocket queda para un entorno AWS de pruebas. [OWASP Web Security Testing Guide](https://wstg.owasp.org/)

| Prueba | Ejecución | Resultado |
| --- | --- | --- |
| SAST | Semgrep CE con `p/default` y `p/typescript`, telemetría desactivada | 18 archivos, 225 reglas ejecutadas, 0 alertas y aproximadamente 100 % de las líneas analizadas por el parser. |
| Búsqueda de secretos | `git grep` sobre el commit, limitado a patrones de claves AWS, tokens GitHub y cabeceras de claves privadas | 0 coincidencias para esos patrones. El alcance se limita a los archivos del commit. |
| SCA | `npm audit` sobre el lockfile, con dependencias de desarrollo y con `--omit=dev` | 18 entradas de paquete en total, 17 moderadas y 1 baja. Con `--omit=dev` quedaron 2 entradas moderadas vinculadas al mismo aviso. npm devolvió código `1` en ambos casos por los avisos. |
| DAST local | Peticiones HTTP al manejador real con identidades y respuestas de DynamoDB de prueba | 11 de 11 casos correctos. La compilación Angular también pasó. |
| Regresión de seguridad | `npm run check` y `npm test` | Comprobación de tipos correcta y 11 de 11 pruebas aprobadas. |
| IaC | `cdk synth` e inspección de CloudFormation | 79 recursos sintetizados. Se confirmaron controles declarados de acceso y cifrado. Ambas etapas de API Gateway carecían de `AccessLogSettings`. |

## Resultados del análisis estático y de infraestructura

- **SAST.** El resultado refleja los patrones y lenguajes cubiertos por las reglas. La revisión manual confirmó que la SPA guarda los tokens de identidad, acceso y renovación en `sessionStorage`. El cierre de sesión los borra y solicita revocación. La exposición es de diseño y depende de que alguien consiga ejecutar JavaScript en el mismo origen. [Almacenamiento de sesión](https://github.com/Luis-045/Software-seguro/blob/0fce80398fac324d71a80bd149284c7870da86d1/src/session.ts#L34-L86) · [Semgrep CE](https://semgrep.dev/products/community-edition) · [Gestión de sesiones de OWASP](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)
- **Controles presentes en CDK.** S3 tiene bloqueo de acceso público y CloudFront usa control de acceso al origen, redirección a HTTPS y asociación condicional de WAF. La política de respuesta incluye CSP con `script-src 'self'`, HSTS y protección contra enmarcado. Las dos tablas de DynamoDB declaran cifrado, recuperación puntual y protección de borrado. En HTTP, la ruta `$default` usa JWT y `OPTIONS` queda habilitado para preflight. El WebSocket comprueba el ticket y su caducidad en la Lambda de conexión. [Borde y almacenamiento](https://github.com/Luis-045/Software-seguro/blob/0fce80398fac324d71a80bd149284c7870da86d1/infra/app.ts#L31-L114) · [API y cabeceras](https://github.com/Luis-045/Software-seguro/blob/0fce80398fac324d71a80bd149284c7870da86d1/infra/app.ts#L193-L229) · [Validación del ticket](https://github.com/Luis-045/Software-seguro/blob/0fce80398fac324d71a80bd149284c7870da86d1/server/realtime.ts#L43-L66)
- **Registros de API Gateway.** Ni `$default` en HTTP ni `dev` en WebSocket declaran registros de acceso. Los eventos de aplicación aportan trazabilidad a solicitudes que llegan a Lambda. Esta configuración deja con menos información diagnósticos como un rechazo del autorizador HTTP antes de invocar el manejador. [Etapas de API Gateway](https://github.com/Luis-045/Software-seguro/blob/0fce80398fac324d71a80bd149284c7870da86d1/infra/app.ts#L193-L211) · [Registros de HTTP](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-logging.html) · [Registros de WebSocket](https://docs.aws.amazon.com/apigateway/latest/developerguide/websocket-api-logging.html)

## Avisos de dependencias

`npm audit` cuenta paquetes afectados, incluidos los que incorporan dependencias vulnerables. Las 18 entradas proceden de tres avisos distintos. El conjunto que npm etiqueta como producción incluye `aws-cdk-lib` porque está en `dependencies`. En este proyecto se usa para sintetizar infraestructura. El análisis de dependencias e importaciones ubicó las copias afectadas en las herramientas de compilación y despliegue. [Lockfile](https://github.com/Luis-045/Software-seguro/blob/0fce80398fac324d71a80bd149284c7870da86d1/package-lock.json) · [Infraestructura CDK](https://github.com/Luis-045/Software-seguro/blob/0fce80398fac324d71a80bd149284c7870da86d1/infra/app.ts) · [Documentación de npm audit](https://docs.npmjs.com/cli/audit/)

| Aviso | Versión instalada y origen | Interpretación |
| --- | --- | --- |
| GHSA-g3hv-75wg-m249 · Moderado | `minimatch 10.2.6`, incluido en `aws-cdk-lib 2.275.0` y en la cadena de Angular CLI | Posible consumo excesivo de recursos al procesar patrones. `aws-cdk-lib` y `minimatch` cuentan como dos entradas en el informe con `--omit=dev`. AWS CDK `2.278.0` incorpora `minimatch 11.0.8` para corregir este aviso en su paquete. [Aviso del mantenedor](https://github.com/isaacs/minimatch/security/advisories/GHSA-g3hv-75wg-m249) · [AWS CDK 2.278.0](https://github.com/aws/aws-cdk/releases/tag/v2.278.0) |
| GHSA-3g3m-2fjr-6pw4 · Moderado | `glob 13.0.6`, transitivo de `@angular/cli 21.2.29` | El procesamiento de archivos puede continuar tras una señal de cancelación. El aviso indica `glob 14.0.2` como versión corregida. La exposición evaluada corresponde a la cadena de herramientas de desarrollo. [Aviso de glob](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4) |
| GHSA-g7r4-m6w7-qqqr · Bajo | `esbuild 0.27.7`, dependencia directa de desarrollo | La alerta se refiere al servidor de desarrollo de esbuild en Windows. La prueba HTTP de este reporte sirvió archivos compilados con Node. La versión corregida indicada es `0.28.1`. [Aviso de esbuild](https://github.com/advisories/GHSA-g7r4-m6w7-qqqr) |

## Pruebas dinámicas locales

El programa de pruebas ejecuta `server/http.ts` detrás de un adaptador HTTP local. Simula el contexto de identidad que normalmente entrega API Gateway y las respuestas de DynamoDB. Verifica las reglas de la aplicación que reciben ese contexto. La validación real de un JWT y las políticas de origen corresponden al entorno desplegado. [Programa de pruebas HTTP](pruebas/http-local.cjs) · [Manejador HTTP](https://github.com/Luis-045/Software-seguro/blob/0fce80398fac324d71a80bd149284c7870da86d1/server/http.ts#L348-L389)

| Caso | Condición | Esperado y observado |
| --- | --- | --- |
| D-01 | Perfil con sesión activa | `200`. Incluye el identificador y omite el correo y su marca interna de verificación. |
| D-02 | Sesión revocada | `401`. |
| D-03 | Cuenta sin correo verificado | `403`. |
| D-04 | Usuario ajeno a un grupo | `403` al solicitar el historial. |
| D-05 | Miembro incorporado tras el primer mensaje | `200`. Devuelve únicamente el mensaje posterior a su alta. |
| D-06 | Historial entre usuarios con bloqueo | `200`. Devuelve secuencia y marca de ocultación sin el texto. |
| D-07 | Límite de búsqueda alcanzado, simulado en DynamoDB | `429` con `Retry-After: 60`. |
| D-08 | JSON incompleto en una solicitud | `400` con mensaje genérico. |
| D-09 | Ruta inexistente | `404` con mensaje genérico. |
| D-10 | Solicitud `OPTIONS` al manejador | `204` con cuerpo vacío. |
| D-11 | HTML compilado de Angular | `200`. Carga un solo módulo JavaScript local, con hash en el nombre. |

Los nueve casos de API con identidad incluyeron `Cache-Control: no-store` y respuesta JSON. Las pruebas de regresión cubrieron además el borrado con reautenticación, la revocación en el manejador WebSocket, los contactos mutuos, la concurrencia de roles, Web Push y auditoría. [Pruebas de seguridad y regresión](https://github.com/Luis-045/Software-seguro/blob/0fce80398fac324d71a80bd149284c7870da86d1/server/security.test.ts) · [Prueba de historial](https://github.com/Luis-045/Software-seguro/blob/0fce80398fac324d71a80bd149284c7870da86d1/server/history.test.ts) · [Prueba de deduplicación](https://github.com/Luis-045/Software-seguro/blob/0fce80398fac324d71a80bd149284c7870da86d1/server/data.test.ts)

## Recomendaciones priorizadas

| Prioridad | Acción | Criterio de cierre |
| --- | --- | --- |
| 1 | Actualizar `aws-cdk-lib` a una versión compatible que incluya la corrección de `minimatch`, tomando `2.278.0` como referencia. Actualizar `esbuild` a una versión compatible fuera del rango afectado y revisar una actualización de Angular CLI que incorpore `glob` corregido. npm sugirió bajar Angular CLI a `16.2.16` en el informe completo. Esa opción introduce un cambio mayor desde Angular 21, así que conviene validar las actualizaciones por separado. | Revisar `npm ls minimatch glob esbuild`, repetir ambas auditorías y ejecutar pruebas, compilación y síntesis. Revisar el diff de CloudFormation antes de desplegar. |
| 1 | Activar registros JSON de acceso en las dos etapas de API Gateway con identificador de solicitud, ruta, estado y error de integración. Definir retención y excluir tokens, tickets y cuerpos. | En AWS, comprobar que CloudWatch registra solicitudes aceptadas y rechazadas, incluidas las que se detienen antes de Lambda. |
| 2 | Ejecutar una prueba de aceptación en AWS con cuentas sintéticas. Verificar JWT de Cognito, CORS y cabeceras reales, conexión y revocación por WebSocket, reautenticación para borrado y aislamiento de notificaciones. | Registrar entorno, resultado esperado y observado, y evidencia de CloudWatch sin credenciales ni datos personales. |
| 2 | Evaluar una sesión gestionada por servidor con cookies `HttpOnly` y `Secure`, acompañada de protección CSRF, para reducir la exposición de credenciales a JavaScript. Mantener la CSP y las comprobaciones de revocación existentes durante el cambio. | Confirmar que la sesión funciona y se revoca, que el token de renovación queda fuera del almacenamiento de JavaScript y que el control CSRF cubre las operaciones con estado. |

## Repetir las pruebas

Ejecutar desde la raíz del proyecto, con Node.js, dependencias del lockfile y Semgrep CE instalados.

```powershell
npm ci
npm run check
npm test
npm run build
node --import tsx seguridad/pruebas/http-local.cjs
npm run synth -- --quiet -c stage=dev
semgrep scan --oss-only --metrics off --disable-version-check --config p/default --config p/typescript src server infra
npm audit --json --package-lock-only
npm audit --omit=dev --json --package-lock-only
git grep -I -l -E -e '((AKIA|ASIA)[A-Z0-9]{16}|gh[pousr]_[a-zA-Z0-9]{36}|github_pat_[a-zA-Z0-9_]{60,}|-----BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----)' 0fce803 -- src server infra .github '*.json' '*.md'
```

La plantilla `cdk.out/Chat-dev.template.json` permite revisar `AWS::ApiGatewayV2::Stage`, `AWS::ApiGatewayV2::Route` y `AWS::CloudFront::ResponseHeadersPolicy`. Los paquetes de reglas y el catálogo de alertas se actualizan con el tiempo. Registrar la fecha y las nuevas versiones al comparar resultados.
