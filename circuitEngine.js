import { BOARDS, getBoardById } from './boardData.js';

/**
 * Recommends compatible boards based on natural-language project requirements.
 */
export function recommendBoards(prompt) {
  const p = String(prompt || '').toLowerCase();
  const needsWifi = /wi-?fi|iot|mqtt|http|web ?server|cloud|blynk|firebase|esp/.test(p);
  const needsBle = /bluetooth|ble/.test(p);
  const needsManyPins = /many|robot|arm|mega|display.*matrix|lcd|16\+|\b[2-9]\d ?(led|pin|sensor)/.test(p);
  const needsCompact = /compact|small|mini|nano|breadboard|wearable/.test(p);
  const needsHid = /hid|keyboard|mouse|gamepad|joystick usb|leonardo/.test(p);
  const needsHighAdc = /12-?bit|precision adc|stm32|blue ?pill|fast/.test(p);
  const needsMicroPython = /micropython|python|pico|rp2040/.test(p);

  const scored = BOARDS.map((board) => {
    let score = 50;
    const reasons = [];

    if (needsWifi) {
      if (board.interfaces.wifi) {
        score += 35;
        reasons.push('Built-in 2.4 GHz Wi-Fi');
      } else {
        score -= 30;
      }
    }
    if (needsBle) {
      if (board.interfaces.bluetooth) {
        score += 30;
        reasons.push('Built-in Bluetooth / BLE');
      } else {
        score -= 20;
      }
    }
    if (needsManyPins && board.digitalPinCount >= 30) {
      score += 28;
      reasons.push(`${board.digitalPinCount} digital I/O & ${board.analogPinCount} analog pins`);
    }
    if (needsCompact && board.dimensionsMm.width <= 26) {
      score += 22;
      reasons.push(`Compact ${board.dimensionsMm.length} × ${board.dimensionsMm.width} mm footprint`);
    }
    if (needsHid && board.interfaces.usbNative) {
      score += 25;
      reasons.push('Native USB HID capability');
    }
    if (needsHighAdc && board.adc.resolutionBits >= 12) {
      score += 20;
      reasons.push(`${board.adc.resolutionBits}-bit ADC resolution`);
    }
    if (needsMicroPython && board.firmwareEnv.supported.includes('MicroPython')) {
      score += 25;
      reasons.push('First-class MicroPython support');
    }
    if (p.includes('uno') && board.id === 'arduino-uno-r3') {
      score += 40;
      reasons.push('Explicitly requested Arduino Uno R3');
    }
    if (p.includes('mega') && board.id === 'arduino-mega-2560') {
      score += 40;
      reasons.push('Explicitly requested Arduino Mega 2560');
    }
    if (p.includes('nano') && board.id === 'arduino-nano') {
      score += 40;
      reasons.push('Explicitly requested Arduino Nano');
    }
    if (p.includes('leonardo') && board.id === 'arduino-leonardo') {
      score += 40;
      reasons.push('Explicitly requested Arduino Leonardo');
    }
    if (p.includes('esp32') && board.id === 'esp32-devkit-v1') {
      score += 40;
      reasons.push('Explicitly requested ESP32 DevKit');
    }
    if ((p.includes('esp8266') || p.includes('nodemcu')) && board.id === 'esp8266-nodemcu') {
      score += 40;
      reasons.push('Explicitly requested ESP8266 NodeMCU');
    }
    if (p.includes('pico w') && board.id === 'raspberry-pi-pico-w') {
      score += 45;
      reasons.push('Explicitly requested Raspberry Pi Pico W');
    } else if (p.includes('pico') && board.id === 'raspberry-pi-pico') {
      score += 35;
      reasons.push('Explicitly requested Raspberry Pi Pico');
    }
    if (p.includes('stm32') && board.id === 'stm32-bluepill') {
      score += 40;
      reasons.push('Explicitly requested STM32 Blue Pill');
    }

    if (reasons.length === 0) {
      if (board.id === 'arduino-uno-r3') {
        score += 15;
        reasons.push('Best beginner 5 V board with wide library support');
      } else if (board.id === 'esp32-devkit-v1') {
        score += 10;
        reasons.push('Versatile 3.3 V dual-core MCU with Wi-Fi & BLE');
      }
    }

    return {
      boardId: board.id,
      name: board.name,
      logicVoltage: board.logicVoltage,
      wifi: board.interfaces.wifi,
      bluetooth: board.interfaces.bluetooth,
      score,
      reasons,
    };
  });

  return scored.sort((a, b) => b.score - a.score);
}

/**
 * Picks the next unused pin matching a required capability.
 */
function allocatePin(board, usedPins, requiredCap, preferAvoidStrapping = true) {
  const candidates = board.pinout.filter((pin) => {
    if (usedPins.has(pin.id)) return false;
    if (!pin.capabilities.includes(requiredCap)) return false;
    // Never auto-assign UART TX/RX used for USB serial programming unless requested explicitly
    if (requiredCap === 'DIGITAL' && (pin.capabilities.includes('UART_TX') || pin.capabilities.includes('UART_RX'))) {
      return false;
    }
    if (requiredCap === 'DIGITAL' && pin.capabilities.includes('INPUT_ONLY')) {
      return false;
    }
    return true;
  });

  if (candidates.length === 0) return null;
  if (preferAvoidStrapping) {
    const clean = candidates.find((p) => !/strapping|boot fail|active low/i.test(p.notes || ''));
    if (clean) {
      usedPins.add(clean.id);
      return clean;
    }
  }
  const chosen = candidates[0];
  usedPins.add(chosen.id);
  return chosen;
}

function getGroundPin(board, idx = 0) {
  const gnds = board.pinout.filter((p) => p.capabilities.includes('GND'));
  return gnds[idx % Math.max(gnds.length, 1)] || null;
}

function getPowerPin(board, desiredVoltage) {
  if (desiredVoltage === 5) {
    return (
      board.pinout.find((p) => p.capabilities.includes('POWER_5V')) ||
      board.pinout.find((p) => p.capabilities.includes('POWER_VIN')) ||
      board.pinout.find((p) => p.capabilities.includes('POWER_3V3'))
    );
  }
  return (
    board.pinout.find((p) => p.capabilities.includes('POWER_3V3')) ||
    board.pinout.find((p) => p.capabilities.includes('POWER_5V'))
  );
}

/**
 * Generates a complete board-aware CircuitGraph, runs DRC, and generates firmware code.
 */
export function generateCircuitFromPrompt(prompt, requestedBoardId = null) {
  const recommendations = recommendBoards(prompt);
  const board = (requestedBoardId && getBoardById(requestedBoardId)) || getBoardById(recommendations[0].boardId);
  if (!board) {
    throw new Error(`Unsupported board ID: ${requestedBoardId}`);
  }

  const p = String(prompt || '').toLowerCase();
  const wantsLed = /led|blink|light|lamp|status|rgb|indicator/.test(p);
  const wantsButton = /button|switch|push|trigger|input/.test(p);
  const wantsUltrasonic = /ultrasonic|hc-?sr04|distance|sonar|obstacle/.test(p);
  const wantsDht = /dht|temp|humidity|weather|climate|sensor/.test(p);
  const wantsOled = /oled|ssd1306|display|screen|i2c/.test(p);
  const wantsServo = /servo|sg90|motor|angle|pan|tilt/.test(p);
  const wantsPot = /potentiometer|knob|dimmer|analog|dial/.test(p);
  const wantsBuzzer = /buzzer|alarm|beep|sound|piezo/.test(p);

  const hasAny = wantsLed || wantsButton || wantsUltrasonic || wantsDht || wantsOled || wantsServo || wantsPot || wantsBuzzer;

  const usedPins = new Set();
  const nodes = [
    {
      id: 'mcu-1',
      type: 'board',
      label: board.name,
      boardId: board.id,
      x: 240,
      y: 220,
      voltage: board.logicVoltage,
    },
  ];
  const edges = [];
  const firmwareSetupLines = [];
  const firmwareLoopLines = [];
  const firmwareDefines = [];
  const notes = [];
  let gndIdx = 0;

  const addLed = (label = 'LED1', color = '#ef4444') => {
    const pin = allocatePin(board, usedPins, 'PWM') || allocatePin(board, usedPins, 'DIGITAL');
    if (!pin) return;
    const resistorOhms = board.logicVoltage === 5 ? 220 : 100;
    const estCurrentMa = Number((((board.logicVoltage - 2.0) / resistorOhms) * 1000).toFixed(1));
    const gnd = getGroundPin(board, gndIdx++);
    const ledId = `led-${nodes.length}`;
    const resId = `res-${nodes.length}`;

    nodes.push({
      id: resId,
      type: 'resistor',
      label: `${resistorOhms}Ω`,
      value: `${resistorOhms}Ω`,
      resistanceOhms: resistorOhms,
      x: 520,
      y: 120 + (edges.length % 4) * 55,
      voltage: board.logicVoltage,
    });
    nodes.push({
      id: ledId,
      type: 'led',
      label,
      color,
      forwardVoltage: 2.0,
      estimatedCurrentMa: estCurrentMa,
      x: 640,
      y: 120 + (edges.length % 4) * 55,
      voltage: board.logicVoltage,
    });
    edges.push({
      id: `edge-${edges.length + 1}`,
      fromNode: 'mcu-1',
      fromPin: pin.id,
      toNode: resId,
      toPin: '1',
      signal: 'GPIO_OUT',
      voltage: board.logicVoltage,
      currentMa: estCurrentMa,
      wireColor: '#f59e0b',
    });
    edges.push({
      id: `edge-${edges.length + 1}`,
      fromNode: resId,
      fromPin: '2',
      toNode: ledId,
      toPin: 'A',
      signal: 'LED_DRIVE',
      voltage: board.logicVoltage,
      currentMa: estCurrentMa,
      wireColor: '#f97316',
    });
    if (gnd) {
      edges.push({
        id: `edge-${edges.length + 1}`,
        fromNode: ledId,
        fromPin: 'K',
        toNode: 'mcu-1',
        toPin: gnd.id,
        signal: 'GND',
        voltage: 0,
        currentMa: estCurrentMa,
        wireColor: '#334155',
      });
    }
    const pinConst = `${label}_PIN`;
    firmwareDefines.push(`const int ${pinConst} = ${pin.gpio ?? pin.id}; // ${pin.label} (${estCurrentMa} mA w/ ${resistorOhms}Ω)`);
    firmwareSetupLines.push(`  pinMode(${pinConst}, OUTPUT);`);
    firmwareLoopLines.push(`  digitalWrite(${pinConst}, HIGH);\n  delay(500);\n  digitalWrite(${pinConst}, LOW);\n  delay(500);`);
    notes.push(`Sized ${resistorOhms}Ω current-limiting resistor for ${label} at ${board.logicVoltage} V logic (~${estCurrentMa} mA).`);
  };

  if (wantsLed || !hasAny) {
    addLed('LED1', '#22c55e');
  }

  if (wantsButton) {
    const pin = allocatePin(board, usedPins, 'DIGITAL');
    const gnd = getGroundPin(board, gndIdx++);
    if (pin && gnd) {
      const btnId = `btn-${nodes.length}`;
      nodes.push({
        id: btnId,
        type: 'button',
        label: 'BTN1',
        x: 560,
        y: 300,
        voltage: board.logicVoltage,
      });
      edges.push({
        id: `edge-${edges.length + 1}`,
        fromNode: 'mcu-1',
        fromPin: pin.id,
        toNode: btnId,
        toPin: '1',
        signal: 'INPUT_PULLUP',
        voltage: board.logicVoltage,
        currentMa: 0.2,
        wireColor: '#38bdf8',
      });
      edges.push({
        id: `edge-${edges.length + 1}`,
        fromNode: btnId,
        fromPin: '2',
        toNode: 'mcu-1',
        toPin: gnd.id,
        signal: 'GND',
        voltage: 0,
        currentMa: 0.2,
        wireColor: '#334155',
      });
      firmwareDefines.push(`const int BTN1_PIN = ${pin.gpio ?? pin.id}; // ${pin.label} (internal pull-up)`);
      firmwareSetupLines.push(`  pinMode(BTN1_PIN, INPUT_PULLUP);`);
      firmwareLoopLines.push(`  if (digitalRead(BTN1_PIN) == LOW) {\n    Serial.println("Button pressed");\n    delay(150);\n  }`);
    }
  }

  if (wantsPot) {
    const pin = allocatePin(board, usedPins, 'ANALOG');
    const pwr = getPowerPin(board, board.logicVoltage);
    const gnd = getGroundPin(board, gndIdx++);
    if (pin && pwr && gnd) {
      const potId = `pot-${nodes.length}`;
      nodes.push({
        id: potId,
        type: 'potentiometer',
        label: 'POT1 (10kΩ)',
        x: 560,
        y: 360,
        voltage: board.logicVoltage,
      });
      edges.push({
        id: `edge-${edges.length + 1}`,
        fromNode: 'mcu-1',
        fromPin: pwr.id,
        toNode: potId,
        toPin: 'VCC',
        signal: 'POWER',
        voltage: board.logicVoltage,
        currentMa: 0.5,
        wireColor: '#ef4444',
      });
      edges.push({
        id: `edge-${edges.length + 1}`,
        fromNode: potId,
        fromPin: 'WIPER',
        toNode: 'mcu-1',
        toPin: pin.id,
        signal: 'ANALOG_IN',
        voltage: board.logicVoltage,
        currentMa: 0.1,
        wireColor: '#a855f7',
      });
      edges.push({
        id: `edge-${edges.length + 1}`,
        fromNode: potId,
        fromPin: 'GND',
        toNode: 'mcu-1',
        toPin: gnd.id,
        signal: 'GND',
        voltage: 0,
        currentMa: 0.5,
        wireColor: '#334155',
      });
      firmwareDefines.push(`const int POT_PIN = ${pin.id.startsWith('A') ? pin.id : (pin.gpio ?? pin.id)}; // ${pin.label} (${board.adc.resolutionBits}-bit ADC)`);
      firmwareLoopLines.push(`  int potVal = analogRead(POT_PIN);\n  Serial.print("ADC: ");\n  Serial.println(potVal);`);
    }
  }

  if (wantsDht) {
    const pin = allocatePin(board, usedPins, 'DIGITAL');
    const pwr = getPowerPin(board, board.logicVoltage);
    const gnd = getGroundPin(board, gndIdx++);
    if (pin && pwr && gnd) {
      const id = `dht-${nodes.length}`;
      nodes.push({
        id,
        type: 'sensor',
        label: 'DHT22 Temp/Humidity',
        voltage: board.logicVoltage,
        operatingVoltage: '3.3–5 V',
        x: 600,
        y: 230,
      });
      edges.push({
        id: `edge-${edges.length + 1}`,
        fromNode: 'mcu-1',
        fromPin: pwr.id,
        toNode: id,
        toPin: 'VCC',
        signal: 'POWER',
        voltage: board.logicVoltage,
        currentMa: 1.5,
        wireColor: '#ef4444',
      });
      edges.push({
        id: `edge-${edges.length + 1}`,
        fromNode: 'mcu-1',
        fromPin: pin.id,
        toNode: id,
        toPin: 'DATA',
        signal: 'ONE_WIRE',
        voltage: board.logicVoltage,
        currentMa: 1,
        wireColor: '#10b981',
      });
      edges.push({
        id: `edge-${edges.length + 1}`,
        fromNode: id,
        fromPin: 'GND',
        toNode: 'mcu-1',
        toPin: gnd.id,
        signal: 'GND',
        voltage: 0,
        currentMa: 1.5,
        wireColor: '#334155',
      });
      firmwareDefines.push(`const int DHT_PIN = ${pin.gpio ?? pin.id}; // ${pin.label} (DHT22 data w/ 10kΩ pull-up)`);
      firmwareLoopLines.push(`  // Read DHT22 using DHT library on DHT_PIN\n  Serial.println("Polling DHT22 sensor...");`);
    }
  }

  if (wantsOled) {
    const sda = allocatePin(board, usedPins, 'I2C_SDA');
    const scl = allocatePin(board, usedPins, 'I2C_SCL');
    const pwr = getPowerPin(board, 3.3);
    const gnd = getGroundPin(board, gndIdx++);
    if (sda && scl && pwr && gnd) {
      const id = `oled-${nodes.length}`;
      nodes.push({
        id,
        type: 'display',
        label: 'SSD1306 OLED (I2C)',
        voltage: 3.3,
        x: 610,
        y: 80,
      });
      edges.push(
        { id: `edge-${edges.length + 1}`, fromNode: 'mcu-1', fromPin: pwr.id, toNode: id, toPin: 'VCC', signal: 'POWER', voltage: 3.3, currentMa: 15, wireColor: '#ef4444' },
        { id: `edge-${edges.length + 1}`, fromNode: 'mcu-1', fromPin: sda.id, toNode: id, toPin: 'SDA', signal: 'I2C_SDA', voltage: board.logicVoltage, currentMa: 0.5, wireColor: '#38bdf8' },
        { id: `edge-${edges.length + 1}`, fromNode: 'mcu-1', fromPin: scl.id, toNode: id, toPin: 'SCL', signal: 'I2C_SCL', voltage: board.logicVoltage, currentMa: 0.5, wireColor: '#eab308' },
        { id: `edge-${edges.length + 1}`, fromNode: id, fromPin: 'GND', toNode: 'mcu-1', toPin: gnd.id, signal: 'GND', voltage: 0, currentMa: 15, wireColor: '#334155' },
      );
      firmwareDefines.push(`// I2C OLED SSD1306: SDA=${sda.label}, SCL=${scl.label}`);
      notes.push(`Connected SSD1306 OLED via hardware I2C (${sda.label} / ${scl.label}).`);
    }
  }

  if (wantsUltrasonic) {
    const trig = allocatePin(board, usedPins, 'DIGITAL');
    const echo = allocatePin(board, usedPins, 'DIGITAL');
    const pwr = getPowerPin(board, 5);
    const gnd = getGroundPin(board, gndIdx++);
    if (trig && echo && pwr && gnd) {
      const id = `hcsr04-${nodes.length}`;
      nodes.push({
        id,
        type: 'ultrasonic',
        label: 'HC-SR04 Ultrasonic',
        voltage: 5,
        operatingVoltage: '5 V',
        x: 610,
        y: 190,
      });
      edges.push(
        { id: `edge-${edges.length + 1}`, fromNode: 'mcu-1', fromPin: pwr.id, toNode: id, toPin: 'VCC', signal: 'POWER', voltage: 5, currentMa: 15, wireColor: '#ef4444' },
        { id: `edge-${edges.length + 1}`, fromNode: 'mcu-1', fromPin: trig.id, toNode: id, toPin: 'TRIG', signal: 'GPIO_OUT', voltage: board.logicVoltage, currentMa: 1, wireColor: '#22d3ee' },
        { id: `edge-${edges.length + 1}`, fromNode: id, fromPin: 'ECHO', toNode: 'mcu-1', toPin: echo.id, signal: 'ECHO_5V', voltage: board.logicVoltage < 5 ? 5 : 5, currentMa: 1, wireColor: '#f43f5e' },
        { id: `edge-${edges.length + 1}`, fromNode: id, fromPin: 'GND', toNode: 'mcu-1', toPin: gnd.id, signal: 'GND', voltage: 0, currentMa: 15, wireColor: '#334155' },
      );
      if (board.logicVoltage < 5) {
        notes.push(`SAFETY: HC-SR04 ECHO outputs 5 V! Use a 1kΩ/2kΩ voltage divider or bidirectional level shifter before ${board.shortName} ${echo.label} (3.3 V max).`);
      }
      firmwareDefines.push(`const int TRIG_PIN = ${trig.gpio ?? trig.id}; // ${trig.label}`);
      firmwareDefines.push(`const int ECHO_PIN = ${echo.gpio ?? echo.id}; // ${echo.label}`);
      firmwareSetupLines.push(`  pinMode(TRIG_PIN, OUTPUT);\n  pinMode(ECHO_PIN, INPUT);`);
    }
  }

  if (wantsServo) {
    const pwm = allocatePin(board, usedPins, 'PWM');
    const pwr = getPowerPin(board, 5);
    const gnd = getGroundPin(board, gndIdx++);
    if (pwm && pwr && gnd) {
      const id = `servo-${nodes.length}`;
      nodes.push({
        id,
        type: 'servo',
        label: 'SG90 Servo Motor',
        voltage: 5,
        x: 610,
        y: 320,
      });
      edges.push(
        { id: `edge-${edges.length + 1}`, fromNode: 'mcu-1', fromPin: pwr.id, toNode: id, toPin: 'VCC', signal: 'POWER', voltage: 5, currentMa: 180, wireColor: '#ef4444' },
        { id: `edge-${edges.length + 1}`, fromNode: 'mcu-1', fromPin: pwm.id, toNode: id, toPin: 'SIG', signal: 'PWM', voltage: board.logicVoltage, currentMa: 1, wireColor: '#f59e0b' },
        { id: `edge-${edges.length + 1}`, fromNode: id, fromPin: 'GND', toNode: 'mcu-1', toPin: gnd.id, signal: 'GND', voltage: 0, currentMa: 180, wireColor: '#334155' },
      );
      firmwareDefines.push(`// Servo PWM signal on ${pwm.label}`);
      notes.push('Power servo motors from a dedicated 5 V rail with shared GND if stall current exceeds USB 500 mA.');
    }
  }

  if (wantsBuzzer) {
    const pin = allocatePin(board, usedPins, 'PWM') || allocatePin(board, usedPins, 'DIGITAL');
    const gnd = getGroundPin(board, gndIdx++);
    if (pin && gnd) {
      const id = `buzzer-${nodes.length}`;
      nodes.push({ id, type: 'buzzer', label: 'Active Buzzer', voltage: board.logicVoltage, x: 580, y: 265 });
      edges.push(
        { id: `edge-${edges.length + 1}`, fromNode: 'mcu-1', fromPin: pin.id, toNode: id, toPin: '+', signal: 'PWM', voltage: board.logicVoltage, currentMa: 10, wireColor: '#ec4899' },
        { id: `edge-${edges.length + 1}`, fromNode: id, fromPin: '-', toNode: 'mcu-1', toPin: gnd.id, signal: 'GND', voltage: 0, currentMa: 10, wireColor: '#334155' },
      );
      firmwareDefines.push(`const int BUZZER_PIN = ${pin.gpio ?? pin.id}; // ${pin.label}`);
      firmwareSetupLines.push(`  pinMode(BUZZER_PIN, OUTPUT);`);
    }
  }

  const graph = {
    boardId: board.id,
    nodes,
    edges,
    notes,
  };

  const drc = validateCircuit(graph, board);
  const firmwareCode = `// Generated by CircuitMind AI for ${board.name}
// Processor: ${board.processor} | Logic Voltage: ${board.logicVoltage} V
// FQBN: ${board.firmwareEnv.fqbn}

${firmwareDefines.join('\n')}

void setup() {
  Serial.begin(${board.logicVoltage === 3.3 ? 115200 : 9600});
  delay(200);
  Serial.println("CircuitMind AI: ${board.shortName} initialized");
${firmwareSetupLines.join('\n')}
}

void loop() {
${firmwareLoopLines.length > 0 ? firmwareLoopLines.join('\n\n') : '  delay(100);'}
}
`;

  return {
    board,
    recommendations,
    graph,
    drc,
    firmwareCode,
  };
}

/**
 * Validates a CircuitGraph against verified board electrical specifications.
 * Checks pin conflicts, voltage compatibility, input-only pin misuse, and current limits.
 */
export function validateCircuit(graph, boardInput) {
  const board = typeof boardInput === 'string' ? getBoardById(boardInput) : boardInput;
  const errors = [];
  const warnings = [];

  if (!board) {
    return {
      valid: false,
      errors: ['Unknown development board selected.'],
      warnings: [],
      pinAssignments: [],
      totalEstimatedCurrentMa: 0,
    };
  }

  const pinMap = new Map(board.pinout.map((p) => [p.id, p]));
  const pinUsage = new Map();
  let totalEstimatedCurrentMa = 0;

  for (const edge of graph.edges || []) {
    const isFromMcu = edge.fromNode === 'mcu-1';
    const isToMcu = edge.toNode === 'mcu-1';
    if (!isFromMcu && !isToMcu) continue;

    const mcuPinId = isFromMcu ? edge.fromPin : edge.toPin;
    const pinDef = pinMap.get(mcuPinId);

    if (!pinDef) {
      errors.push(`Edge ${edge.id}: pin "${mcuPinId}" does not exist on ${board.name}.`);
      continue;
    }

    const isPowerOrGnd = pinDef.capabilities.includes('GND') || pinDef.type === 'power';
    const isSharedBus = edge.signal === 'I2C_SDA' || edge.signal === 'I2C_SCL';

    if (!isPowerOrGnd && !isSharedBus) {
      if (pinUsage.has(mcuPinId)) {
        errors.push(`Pin conflict on ${pinDef.label}: assigned to both "${pinUsage.get(mcuPinId)}" and "${edge.signal}".`);
      } else {
        pinUsage.set(mcuPinId, edge.signal);
      }
    }

    // Voltage compatibility check
    const maxPinV = pinDef.maxVoltage ?? board.logicVoltage;
    if (!isPowerOrGnd && typeof edge.voltage === 'number' && edge.voltage > maxPinV + 0.05) {
      errors.push(
        `Unsafe voltage on ${pinDef.label}: ${edge.voltage} V signal connected to a ${maxPinV} V max pin on ${board.shortName}. Add a voltage divider or logic level shifter.`
      );
    }

    // Input-only pin check
    if (isFromMcu && pinDef.capabilities.includes('INPUT_ONLY') && /OUT|PWM|LED|DRIVE/.test(edge.signal || '')) {
      errors.push(`Pin ${pinDef.label} on ${board.shortName} is INPUT ONLY and cannot drive "${edge.signal}".`);
    }

    // Per-pin current check
    if (!isPowerOrGnd && typeof edge.currentMa === 'number') {
      totalEstimatedCurrentMa += edge.currentMa;
      if (edge.currentMa > board.maxCurrentPerPinMa) {
        errors.push(
          `Current limit exceeded on ${pinDef.label}: ${edge.currentMa} mA exceeds recommended ${board.maxCurrentPerPinMa} mA per pin on ${board.shortName}.`
        );
      } else if (edge.currentMa > board.maxCurrentPerPinMa * 0.85) {
        warnings.push(
          `Pin ${pinDef.label} is near current limit (${edge.currentMa} mA / ${board.maxCurrentPerPinMa} mA recommended).`
        );
      }
    }
  }

  if (totalEstimatedCurrentMa > board.totalCurrentLimitMa) {
    warnings.push(
      `Estimated I/O current (${totalEstimatedCurrentMa.toFixed(1)} mA) exceeds board budget (${board.totalCurrentLimitMa} mA). Use external power/transistors.`
    );
  }

  const pinAssignments = [...pinUsage.entries()].map(([pinId, signal]) => {
    const def = pinMap.get(pinId);
    return {
      pinId,
      label: def?.label || pinId,
      signal,
      capabilities: def?.capabilities || [],
      maxVoltage: def?.maxVoltage ?? board.logicVoltage,
    };
  });

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    pinAssignments,
    totalEstimatedCurrentMa: Number(totalEstimatedCurrentMa.toFixed(1)),
  };
}

/**
 * Lightweight static firmware code validator (honestly labeled — not a compiler).
 */
export function validateFirmwareCode(code) {
  const src = String(code || '');
  const issues = [];
  if (!/void\s+setup\s*\(/.test(src)) {
    issues.push({ severity: 'error', message: 'Missing required `void setup()` function.' });
  }
  if (!/void\s+loop\s*\(/.test(src)) {
    issues.push({ severity: 'error', message: 'Missing required `void loop()` function.' });
  }
  const openBraces = (src.match(/\{/g) || []).length;
  const closeBraces = (src.match(/\}/g) || []).length;
  if (openBraces !== closeBraces) {
    issues.push({ severity: 'error', message: `Unbalanced braces: ${openBraces} "{" vs ${closeBraces} "}".` });
  }
  if (/delay\s*\(\s*\d{5,}\s*\)/.test(src)) {
    issues.push({ severity: 'warning', message: 'Long blocking delay() detected (>= 10 s); consider millis().' });
  }
  return {
    valid: issues.filter((i) => i.severity === 'error').length === 0,
    issues,
    note: 'Static syntax check only. Compile/upload via Arduino CLI or PlatformIO for full verification.',
  };
}
