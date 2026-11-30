# Modelo de amenazas del chat en AWS

**Base de la revisión** · Commit `5aba311c98c27da899950af47f813836987afe24` · 28 de noviembre de 2026

El [reporte de mitigaciones del chat en AWS](antes-y-despues.md) compara los 13 hallazgos antes y después de los cambios.

El [reporte de pruebas de seguridad](pruebas-de-seguridad.md) documenta las verificaciones ejecutadas sobre la versión mitigada.

La revisión cubre el cliente Angular, Cognito, las API HTTP y WebSocket, las Lambdas, DynamoDB, las colas, las notificaciones opcionales, la infraestructura CDK y la entrega mediante GitHub Actions. Los componentes y controles descritos proceden del código y de la documentación del proyecto. La configuración efectiva de AWS y GitHub, los proveedores federados habilitados, el tráfico y el comportamiento en producción quedan por verificar. [README del proyecto](../README.md) · [Diseño de arquitectura](../Arquitectura_chat_AWS%20%281%29.pdf)

## Activos y límites de confianza

- **Identidad y sesión.** Cuentas, correo, claims de Cognito, tokens OAuth, tickets WebSocket y conexiones activas.
- **Datos del chat.** Texto, historial, participantes, roles, estados de lectura, presencia, contactos y reportes.
- **Datos de privacidad.** Exportaciones, solicitudes de borrado, datos mantenidos en el navegador, suscripciones push y copias de seguridad.
- **Operación.** Capacidad y presupuesto de AWS, integridad del despliegue, secretos, roles de ejecución y registros de auditoría.

```mermaid
flowchart LR
    subgraph Client[Dispositivo del usuario]
        Browser[Navegador con Angular]
        Local[(sessionStorage e IndexedDB)]
        Browser <--> Local
    end
    subgraph External[Identidad, entrega y CI externos]
        IdP[Proveedor de identidad]
        Push[Proveedor Web Push]
        CI[GitHub Actions]
    end
    subgraph AWS[Cuenta AWS del chat]
        Edge[CloudFront y WAF]
        S3[(S3 privado)]
        Cognito[Cognito]
        HTTP[API Gateway HTTP]
        WS[API Gateway WebSocket]
        App[Lambdas HTTP y WebSocket]
        DB[(DynamoDB)]
        Fanout[Lambda de distribución]
        Privacy[SQS y Lambda de borrado]
        Failures[(Colas de fallos)]
        SES[Resumen con SES]
        Role[Rol IAM de despliegue]
        Edge --> S3
        HTTP --> App
        WS --> App
        App <--> DB
        DB -->|Stream| Fanout
        Fanout --> WS
        App --> Privacy
        Privacy --> DB
        Privacy --> Cognito
        Privacy --> Failures
        Fanout --> Failures
        DB --> SES
        Role -->|CDK y CloudFormation| Edge
    end
    Browser -->|HTTPS| Edge
    Browser <-->|OAuth con PKCE| Cognito
    Cognito <-->|Federación opcional| IdP
    Browser -->|HTTPS con JWT| HTTP
    Browser <-->|WSS con ticket de un solo uso| WS
    Fanout -->|Opcional| Push
    CI -->|OIDC| Role
```

| Límite | Datos que lo cruzan | Control visible en el repositorio |
| --- | --- | --- |
| Navegador ↔ borde web | Aplicación y configuración pública | TLS, distribución CloudFront, ACL de WAF y origen S3 privado con OAC. |
| Navegador ↔ Cognito ↔ proveedor federado | Código OAuth, claims y tokens | Código de autorización con PKCE y `state`, verificación de correo y federación configurable. |
| Navegador ↔ API HTTP y WebSocket | JWT, ticket, mensajes y acciones del usuario | Emisor y audiencia del JWT en HTTP, verificación de `token_use` y `sub`, ticket WebSocket de 45 segundos con consumo transaccional, comprobación de membresía para el historial y el envío. |
| Lambdas ↔ almacenamiento y proveedores | Historial, perfiles, suscripciones y solicitudes de borrado | IAM, transacciones condicionales, cifrado de DynamoDB, recuperación puntual y colas de fallos. |
| GitHub Actions ↔ AWS | Identidad del workflow y artefactos de despliegue | OIDC, acciones fijadas por SHA y job de despliegue limitado a `main` en el workflow. |

[Flujo de sesión](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/src/session.ts#L12-L59) · [Definición CDK](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/infra/app.ts#L26-L189) · [Workflow de despliegue](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/.github/workflows/deploy-chat.yml#L3-L53)

## Método y priorización

Se consideraron usuarios anónimos, cuentas autenticadas, miembros o administradores de grupos, personas con acceso a un navegador compartido y actores con acceso comprometido a una Lambda o al flujo de despliegue. STRIDE orientó la revisión de **S**uplantación, **T**ampering (manipulación), **R**epudio, **I**nformation disclosure (divulgación), **D**enegación de servicio y **E**levación de privilegios. [Microsoft STRIDE](https://learn.microsoft.com/en-us/azure/security/develop/threat-modeling-tool-threats) · [OWASP Threat Modeling](https://cheatsheetseries.owasp.org/cheatsheets/Threat_Modeling_Cheat_Sheet.html)

La puntuación es **probabilidad × impacto**. Probabilidad 1 requiere condiciones poco habituales, 2 requiere un contexto o acceso concreto y 3 corresponde a una condición fácil de alcanzar por el actor descrito. Impacto 1 es limitado, 2 afecta a una cuenta, grupo o proceso acotado, y 3 supone pérdida grave de control de una cuenta, exposición considerable de datos o afectación del servicio. **Alta** equivale a 6–9, **media** a 3–4 y **baja** a 1–2. La valoración considera los controles visibles en el commit. Una puntuación condicional aplica si se verifica la condición indicada.

| ID | Amenaza | STRIDE | Riesgo | Evidencia |
| --- | --- | --- | --- | --- |
| H-01 | Borrado de cuenta autorizado solo por la sesión activa | T, D | Alta · 2×3 | Observada |
| H-02 | Abuso de operaciones costosas fuera del WAF del sitio | D | Alta · 3×3 | Observada |
| H-03 | Permisos de DynamoDB amplios para las Lambdas | T, I, E | Alta · 2×3 | Observada |
| H-04 | Sesión reutilizable tras cerrar sesión | S, I | Alta · 2×3 | Observada en código, probar en AWS |
| H-05 | Acceso de nuevos miembros a mensajes previos | I | Alta condicional · 3×3 | Comportamiento visible, política pendiente |
| H-06 | Asunción del rol de AWS por identidades de CI no previstas | T, E | Alta condicional · 2×3 | Política de confianza por verificar |
| H-07 | Cambios simultáneos de membresía y propiedad | T, D | Media · 2×2 | Riesgo inferido del código |
| H-08 | Contacto directo sin aceptación previa | T, D | Media · 2×2 | Observada |
| H-09 | Notificaciones push de otra cuenta en un navegador compartido | I | Media condicional · 2×2 | Reutilización visible, Web Push opcional |
| H-10 | Rastros de conversación en un navegador compartido | I | Media · 2×2 | Observada |
| H-11 | Trazabilidad incompleta de acciones sensibles | R | Media · 2×2 | Observada en el repositorio |
| H-12 | Reaparición de datos eliminados tras una restauración | I | Media · 1×3 | Riesgo de recuperación, operación por verificar |
| H-13 | Correo no verificado aceptado por confianza federada | S | Media condicional · 2×2 | Opción visible, proveedor y configuración por verificar |

## Hallazgos y criterios de aceptación

### H-01 · Borrado de cuenta sin reautenticación

- **Amenaza e impacto.** Una persona con una sesión ajena abierta podría solicitar la eliminación de la cuenta, con pérdida de acceso y anonimización de mensajes. El aviso de confirmación en la interfaz evita errores de uso. La API identifica al titular a partir del JWT, pero acepta cualquier sesión válida de ese titular para esta operación. La cuenta se marca `deleting` al comenzar el trabajo asíncrono, por lo que puede seguir activa mientras espera en cola. [Solicitud y autenticación](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/http.ts#L174-L178) · [Procesamiento](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/http.ts#L315-L348) · [Confirmación en la interfaz](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/src/main.ts#L455-L462)
- **Mitigación.** Exigir una prueba de autenticación reciente vinculada a la acción. Registrar una única solicitud por usuario, marcar la cuenta como pendiente de borrado junto con el registro de la solicitud y publicar el trabajo mediante un mecanismo con reintentos. Revocar las sesiones y cerrar conexiones cuando se acepte la solicitud.
- **Verificación propuesta.** En pruebas automatizadas de autorización, una sesión sin la prueba reciente recibe una denegación y no crea una solicitud. Con una prueba válida, se crea un solo trabajo, la cuenta queda restringida de inmediato y los reintentos conservan el estado.

### H-02 · Abuso de operaciones costosas

- **Amenaza e impacto.** Una cuenta registrada puede disparar operaciones que amplifican el trabajo en Lambda, DynamoDB y WebSocket. Cada mensaje puede actualizar la bandeja de hasta 100 miembros y distribuirse a varias conexiones. También hay lecturas repetidas en operaciones de búsqueda e historial. El WAF protege CloudFront, que sirve la SPA. El navegador recibe endpoints directos de API Gateway. El WebSocket tiene un límite agregado y un control específico para `typing`. El repositorio carece de cuotas por usuario para enviar mensajes, emitir tickets o buscar. El riesgo incluye aumento de costos, saturación y retrasos de entrega. `SitePaused` deshabilita CloudFront, mientras las API y los procesos de backend siguen declarados en la pila. [Borde web](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/infra/app.ts#L31-L55) · [API y configuración pública](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/infra/app.ts#L153-L184) · [Búsqueda](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/http.ts#L89-L99) · [Distribución de mensajes](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/realtime.ts#L122-L155)
- **Mitigación.** Aplicar cuotas por cuenta, conversación y operación en el servidor, compartidas entre HTTP y WebSocket. Configurar límites de etapa y alarmas de errores, latencia, consumo y presupuesto. Si se requiere un perímetro para la API HTTP, evaluar un diseño compatible con WAF y verificar que el origen quede protegido. Documentar qué recursos detiene una pausa operativa. [Comparación oficial de API de AWS](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-vs-rest.html) · [Throttling de WebSocket en AWS](https://docs.aws.amazon.com/apigateway/latest/developerguide/websocket-api-protect.html)
- **Verificación propuesta.** Probar el limitador con cuentas sintéticas en un entorno aislado. Comprobar que el exceso se rechaza antes de escribir o distribuir, una segunda cuenta sigue operando y las alarmas registran el evento.

### H-03 · Permisos amplios sobre la tabla del chat

- **Amenaza e impacto.** Una Lambda comprometida puede exponer o alterar más datos de los que necesita su función. La fábrica `fn` concede lectura y escritura sobre la tabla a todas las Lambdas que crea, incluidas confirmación, privacidad, WebSocket, distribución y el resumen opcional. El rol se limita a la tabla de la aplicación y los permisos de Secrets Manager y Cognito se asignan por integración. Dentro de una tabla compartida quedan perfiles, mensajes, roles, tickets y suscripciones bajo la misma concesión amplia. [Concesiones y roles](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/infra/app.ts#L118-L150)
- **Mitigación.** Derivar una matriz de llamadas DynamoDB por función y conceder acciones, índices y recursos mínimos. Separar datos sensibles en recursos distintos cuando los patrones de acceso de la tabla única impidan expresar el aislamiento necesario.
- **Verificación propuesta.** Inspeccionar la plantilla sintetizada y validar las políticas con IAM Access Analyzer. Comprobar permisos positivos y denegaciones, como escritura de mensajes desde la función de confirmación. [Mínimo privilegio en IAM](https://docs.aws.amazon.com/IAM/latest/UserGuide/best-practices.html)

### H-04 · Reutilización de credenciales tras cerrar sesión

- **Amenaza e impacto.** Una persona que ya obtuvo un token podría actuar como el titular durante su vigencia. La SPA guarda los tokens, incluido el de renovación si está presente, en `sessionStorage`. El cierre de sesión borra esa copia y redirige a `/logout` de Cognito. El código no invoca revocación ni consulta un estado de sesión revocada desde HTTP o WebSocket. PKCE y `state` protegen el intercambio OAuth, y la expiración del JWT y del ticket limita su ventana. El uso real de credenciales revocadas en la API desplegada requiere verificación. [Sesión de la SPA](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/src/session.ts#L12-L59) · [Vigencia en Cognito](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/infra/app.ts#L86-L90) · [Conexiones WebSocket](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/realtime.ts#L33-L65) · [Revocación en Cognito](https://docs.aws.amazon.com/cognito/latest/developerguide/token-revocation.html)
- **Mitigación.** Revocar el token de renovación al cerrar sesión, acortar la vigencia de las credenciales según el riesgo y aplicar revocación de sesión en la API y las conexiones. Reducir la exposición de credenciales a JavaScript mediante sesiones de servidor con cookies `HttpOnly`, `Secure` y protección CSRF si se adopta ese diseño. Complementarlo con una CSP de CloudFront ajustada a los orígenes del chat. [Políticas administradas de CloudFront](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-managed-response-headers-policies.html)
- **Verificación propuesta.** En una cuenta de pruebas, confirmar que después del cierre de sesión los tokens de esa sesión dejan de autorizar operaciones y que se invalidan las conexiones asociadas según la política de revocación.

### H-05 · Historial previo accesible a nuevos miembros

- **Amenaza e impacto.** En un grupo, un miembro nuevo puede obtener mensajes publicados antes de su incorporación. La ruta de historial comprueba membresía actual y filtra bloqueos. La consulta carece de un límite de secuencia por momento de incorporación. Al añadir a alguien, se inicializa `lastReadSeq` con la secuencia actual para registrar su estado de lectura. El distribuidor también usa la membresía del momento de procesar el evento. Si el historial previo pertenece solo a los miembros que estaban presentes, esta política actual expone conversaciones anteriores, incluso ante distribución retrasada. [Consulta de historial](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/http.ts#L218-L240) · [Alta de miembros](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/http.ts#L264-L274) · [Distribución](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/realtime.ts#L122-L137)
- **Mitigación.** Acordar y documentar qué historial se comparte al incorporar a un miembro. Si la regla es acceso desde la incorporación, guardar una frontera de acceso independiente del acuse de lectura y aplicarla en HTTP, distribución, recuperación de caché y reingreso. Si el historial previo se comparte por diseño, informar a los participantes y dar a los propietarios un control explícito sobre esa política.
- **Verificación propuesta.** Cubrir mensajes anteriores y posteriores al alta, reingreso, paginación y eventos retrasados. Verificar que los resultados de HTTP, WebSocket y caché concuerden con la política acordada.

### H-06 · Alcance del rol de despliegue por verificar

- **Amenaza e impacto.** Una identidad de CI no prevista podría cambiar la aplicación o su infraestructura si la política de confianza del rol acepta un sujeto demasiado amplio. El workflow limita el job a `main`, usa credenciales temporales y fija las acciones por SHA. La variable `AWS_DEPLOY_ROLE_ARN` referencia un rol externo al repositorio. La política de confianza, los permisos efectivos del rol y las reglas de protección de `main` quedan por comprobar en AWS y GitHub. [Workflow](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/.github/workflows/deploy-chat.yml#L15-L53) · [OIDC de GitHub en AWS](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws)
- **Mitigación.** Restringir `aud` y `sub` al repositorio y a la rama o entorno de despliegue autorizado, conforme al formato de identidad efectivo. Proteger `main` y los cambios del workflow con revisiones requeridas. Limitar el rol a la cuenta, pila y funciones de despliegue autorizadas.
- **Verificación propuesta.** Revisar la política de confianza y la protección de rama con sus administradores. En una cuenta de pruebas, confirmar que la identidad autorizada asume el rol y que las identidades fuera del ámbito se rechazan.

### H-07 · Transferencia de propiedad y salida concurrentes

- **Amenaza e impacto.** Una operación simultánea entre miembros autorizados puede dejar un grupo sin propietario. `leave` decide a partir del rol leído y su transacción condiciona el contador y la existencia de la membresía. La transferencia cambia los roles sin incrementar el contador. Si esas decisiones se toman sobre estados distintos, una salida podría eliminar a quien acaba de asumir la propiedad. El efecto potencial es perder acceso a acciones reservadas al propietario. El código usa transacciones en ambas operaciones. La brecha está en la precondición del rol, y el resultado precisa una prueba de concurrencia. [Salida de miembros](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/http.ts#L48-L75) · [Transferencia](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/http.ts#L277-L290)
- **Mitigación.** Condicionar la salida al rol o versión que se leyó e incorporar la propiedad al estado transaccional del grupo. Si falla la precondición, releer el estado y reevaluar la operación.
- **Verificación propuesta.** Cubrir transferencias y salidas concurrentes en una prueba de concurrencia. Todo grupo activo con miembros conserva exactamente un propietario tras resolver las operaciones.

### H-08 · Chat directo sin contacto aceptado

- **Amenaza e impacto.** Un usuario autenticado que conoce el perfil de otro usuario activo puede iniciar un chat directo y provocar mensajes o notificaciones no solicitados. La interfaz ofrece el chat directo desde contactos aceptados. La API comprueba que ambas cuentas estén activas y aplica bloqueos, pero la transacción de creación no consulta el estado de contacto. El impacto principal es acoso o spam dirigido. [Interfaz de contactos](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/src/chat.html#L99-L110) · [Creación del chat directo](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/http.ts#L194-L216)
- **Mitigación.** Si el contacto mutuo es requisito del producto, exigirlo en el servidor mediante una precondición transaccional y definir cómo se manejan conversaciones ya existentes cuando la relación cambia. Si se admiten mensajes de desconocidos, aplicar una bandeja de solicitudes con cuotas y sin notificaciones hasta la aceptación.
- **Verificación propuesta.** Cubrir los estados sin relación, pendiente, aceptado y bloqueado en las pruebas de autorización. Verificar la creación y el envío conforme a la política adoptada.

### H-09 · Notificaciones cruzadas en un navegador compartido

- **Amenaza e impacto.** Con Web Push habilitado, un segundo usuario del mismo perfil de navegador puede ver actividad de la cuenta anterior. La SPA reutiliza `PushSubscription` y el `deviceId` del origen al activar notificaciones, la API los guarda bajo el usuario activo y el cierre de sesión no elimina la asociación anterior. El service worker muestra un aviso genérico y recibe el identificador de la conversación. La API sigue verificando membresía al abrir el chat. La exposición esperada es actividad y metadatos, con contenido de mensajes fuera del payload push implementado. [Registro en el cliente](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/src/main.ts#L428-L437) · [Registro en el servidor](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/http.ts#L148-L155) · [Service worker](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/src/sw.js#L1-L13)
- **Mitigación.** Vincular cada suscripción activa a una sola cuenta o sesión de dispositivo, desvincularla al cerrar sesión y evitar identificadores de conversación en el payload cuando baste un aviso genérico. Resolver el destino después de autenticar al usuario.
- **Verificación propuesta.** Cambiar entre dos cuentas sintéticas en un mismo perfil de navegador y verificar que las notificaciones de la primera dejan de llegar a ese perfil después del cambio.

### H-10 · Texto pendiente conservado en almacenamiento local

- **Amenaza e impacto.** Una persona con acceso al perfil local del navegador o a una ejecución de JavaScript del mismo origen puede acceder al texto pendiente almacenado. Los envíos se registran en `chat-outbox` en IndexedDB. El listado de la interfaz filtra por usuario y el cierre normal limpia el historial, pero no purga los pendientes ni aplica una caducidad. El flujo de borrado de cuenta sí intenta retirar los pendientes del usuario. [IndexedDB de envíos](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/src/session.ts#L65-L81) · [Cierre normal](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/src/main.ts#L105-L112) · [Filtrado y envío](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/src/main.ts#L325-L355) · [Borrado de cuenta](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/src/main.ts#L455-L462)
- **Mitigación.** Definir una retención corta, limpiar pendientes del usuario al cerrar sesión en dispositivos compartidos y avisarle si se perderán mensajes sin enviar. Limpiar al caducar la entrada y cuando se descarte, con un flujo explícito si se decide conservar envíos en un dispositivo de confianza.
- **Verificación propuesta.** Confirmar que después del cierre en un dispositivo compartido no quedan pendientes del usuario en IndexedDB. Verificar que la política de caducidad preserve los reintentos válidos durante el periodo permitido.

### H-11 · Trazabilidad incompleta de acciones sensibles

- **Amenaza e impacto.** Un participante puede disputar una transferencia de propiedad, eliminación de grupo, bloqueo o solicitud de borrado de cuenta. El código registra fallos, métrica de distribución y reportes. Las operaciones sensibles carecen de eventos de auditoría uniformes con actor, resultado, objetivo y correlación. Esto dificulta investigar incidentes y explicar cambios en permisos o estados de cuenta. [Rutas y errores HTTP](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/http.ts#L264-L311) · [Procesamiento y errores de privacidad](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/realtime.ts#L159-L170) · [Grupos de logs de Lambda](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/infra/app.ts#L118-L129)
- **Mitigación.** Emitir eventos estructurados de seguridad para cambios de roles, altas y bajas de miembros, bloqueos, exportaciones y borrados. Registrar actor, acción, destino, resultado e identificador de solicitud con acceso restringido y retención definida. Excluir texto de mensajes, credenciales y otros datos innecesarios. Asegurar que los registros de cambios aceptados se produzcan también durante reintentos o fallos parciales.
- **Verificación propuesta.** Confirmar que acciones autorizadas y denegadas generan un registro atribuible, consultable por el equipo autorizado y libre de secretos o contenido del chat.

### H-12 · Reaparición de datos eliminados en una restauración

- **Amenaza e impacto.** Una restauración a un punto anterior puede reintroducir perfiles, índices de búsqueda, texto de mensajes o suscripciones que se eliminaron después de ese punto. La purga registra `DELETED` en la misma tabla y anonimiza el historial activo. CDK habilita recuperación a un punto en el tiempo y el README advierte que las copias conservan datos hasta vencer su retención. El repositorio no incluye un procedimiento de reconciliación antes de volver a dar servicio con una tabla restaurada. [Purga activa](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/http.ts#L315-L348) · [Configuración de recuperación](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/infra/app.ts#L92-L99) · [Retención documentada](../README.md)
- **Mitigación.** Mantener un registro de eliminaciones mínimo y protegido que sobreviva a la restauración de la tabla, con una retención definida. Restaurar en aislamiento, reconciliar las solicitudes posteriores al punto recuperado y validar los datos y asociaciones antes de habilitar acceso.
- **Verificación propuesta.** Ensayar con datos sintéticos una restauración a un punto anterior a un borrado. Verificar que se reejecuta la reconciliación y que no se vuelven a ofrecer el perfil, el texto ni las suscripciones retiradas.

### H-13 · Confianza en el correo federado

- **Amenaza e impacto.** Una cuenta de un proveedor federado podría aparecer al buscar el correo de otra persona si el despliegue habilita `trustFederatedEmail` y dicho proveedor permite declarar correos sin comprobar su titularidad. Al crear un perfil, la API normalmente comprueba `email_verified`. Con la opción activa, acepta un correo sin ese indicador para Facebook, Microsoft o el proveedor corporativo. El perfil queda asociado al `sub` de Cognito y el índice de búsqueda usa el correo declarado. El riesgo es suplantación en el directorio y contacto con el perfil equivocado. [Creación de perfiles](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/http.ts#L10-L25) · [Búsqueda por correo](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/http.ts#L89-L98) · [Activación en CDK](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/infra/app.ts#L132-L135)
- **Mitigación.** Mantener la opción desactivada por defecto y exigir evidencia de titularidad por proveedor y tenant. Cuando el proveedor carezca de una señal fiable, verificar el correo en la aplicación antes de indexarlo y registrar el origen de la verificación.
- **Verificación propuesta.** En un proveedor de pruebas, comprobar las altas con correo verificado y sin verificar. Verificar que solo los perfiles autorizados aparecen al buscar por correo.

## Prioridades y estado de verificación

1. **Aplicación e infraestructura.** Priorizar el borrado de cuenta, las cuotas de abuso, el alcance IAM y la revocación de sesiones (H-01 a H-04).
2. **Producto y plataforma.** Acordar la visibilidad del historial y el requisito de contacto (H-05 y H-08). Verificar la confianza OIDC, la protección de la rama de despliegue y la política de correos de cada proveedor federado (H-06 y H-13).
3. **Mantenimiento y operación.** Añadir pruebas de concurrencia, aislamiento de notificaciones, retención local, auditoría y restauración (H-07 y H-09 a H-12).

La evidencia de esta entrega es estática. El repositorio ya contiene pruebas de deduplicación concurrente al enviar y de invalidación de la caché de historial al bloquear usuarios. Se revisó su alcance y queda pendiente ejecutarlas, junto con los criterios de aceptación anteriores, en el entorno correspondiente. [Prueba de deduplicación](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/data.test.ts#L5) · [Prueba de historial](https://github.com/Luis-045/Software-seguro/blob/5aba311c98c27da899950af47f813836987afe24/server/history.test.ts#L6)
