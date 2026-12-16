# Homebridge WLED Prometheus

Плагин Homebridge для WLED в стиле homebridge-govee. На каждое устройство WLED он создаёт два аксессуара:

| Аксессуар | Что делает |
|---|---|
| **`<Name>`**, лампа | Вкл/выкл, яркость, цвет, цветовая температура и **Adaptive Lighting** |
| **`<Name> Modes`**, телевизор | Вкл/выкл и входы: **Solid** (эффект 0 WLED, «нулевой эффект») и пресеты WLED из списка |

## Правила

- Цвет или температура, выбранные в Home, всегда включают **Solid**, и вход Modes переключается на Solid.
- Adaptive Lighting работает только в Solid. Если выбрать пресет во входах Modes, AL выключается. Так же он выключается, если эффект или цвет поменяли в стороннем приложении (веб-интерфейс WLED, кнопка).
- Вход **Solid** возвращает последний цвет из Home.
- У Apollo M-1 только RGB-светодиоды, поэтому Кельвины переводятся в RGB формулой Таннера Хелланда. По той же схеме работает и Govee.
- Состояние приходит по WebSocket WLED (`/ws`). Пока WebSocket недоступен, состояние опрашивается по HTTP раз в `pollSeconds` секунд.
- Сообщения `[DEBUG]` пишутся через `log.debug` и видны только при включённом Debug у child bridge.

## Настройка

```json
{
  "platform": "WledPrometheus",
  "name": "WLED Prometheus",
  "devices": [
    {
      "name": "Prometheus 1",
      "host": "192.168.1.104",
      "presets": [ { "id": 3 }, { "id": 6 }, { "id": 7 }, { "id": 8 }, { "id": 10 }, { "id": 11 }, { "id": 12 } ]
    }
  ]
}
```

| Поле | По умолчанию | |
|---|---|---|
| `presets` | пусто | Пресеты WLED, которые станут входами Modes, в этом порядке. `name` задаётся при желании, иначе берётся имя пресета в WLED |
| `adaptiveLighting` | `true` | Добавить Adaptive Lighting лампе |
| `modesName` | `<name> Modes` | Имя телевизора |
| `solidName` | `Solid` | Имя входа Solid |
| `modesPublish` | `bridged` | `external` публикует телевизор отдельным аксессуаром, его добавляют в Home отдельно, с PIN бриджа |
| `pollSeconds` | `10` | Период HTTP-опроса, пока WebSocket недоступен |

Входов не больше 90: HAP-NodeJS разрешает 100 служб на аксессуар.

## Разработка

```sh
npm install
npm test        # сборка и юнит-тесты
npm pack        # homebridge-wled-prometheus-<версия>.tgz для установки в Homebridge
```

Требуется Node.js 22.12 или новее: в нём есть встроенный `WebSocket` и `fetch`, внешних зависимостей нет.
