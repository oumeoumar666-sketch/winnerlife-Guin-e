  // ------------------------------------------------------------------ Caméra

  function updateCamera(dt) {
    if (!S.camera || !S.ball) return;
    const ball = S.ball;
    const side = S.side;
    let targetX;
    let targetY;
    let targetZ;
    let lookX;
    let lookY;
    let lookZ;

    if (S.state === 'menu') {
      const angle = S.elapsed * 0.12;
      targetX = Math.cos(angle) * 21;
      targetY = 13.5;
      targetZ = Math.sin(angle) * 21;
      lookX = 0;
      lookY = 0.6;
      lookZ = 0;
    } else {
      targetX = clamp(ball.x - side * 13.4, -25, 25);
      targetY = S.state === 'goal' ? 15.5 : 14.2;
      targetZ = clamp(ball.z * 0.4, -8.5, 8.5);
      lookX = clamp(ball.x + side * 7.5, -19, 19);
      lookY = 0.55;
      lookZ = clamp(ball.z * 0.55, -7, 7);
    }

    S.camera.position.x = damp(S.camera.position.x, targetX, 3.4, dt);
    S.camera.position.y = damp(S.camera.position.y, targetY, 3.2, dt);
    S.camera.position.z = damp(S.camera.position.z, targetZ, 3.4, dt);

    S.lookTarget.x = damp(S.lookTarget.x, lookX, 5.2, dt);
    S.lookTarget.y = damp(S.lookTarget.y, lookY, 4, dt);
    S.lookTarget.z = damp(S.lookTarget.z, lookZ, 5.2, dt);

    const shake = S.screenShake;
    S.camera.position.x += (Math.random() - 0.5) * shake * 0.5;
    S.camera.position.y += (Math.random() - 0.5) * shake * 0.35;
    S.camera.lookAt(S.lookTarget);
  }

  // ------------------------------------------------------------------ HUD

  function updateHud() {
    if (el.scoreHome) el.scoreHome.textContent = String(S.score[0]);
    if (el.scoreAway) el.scoreAway.textContent = String(S.score[1]);
    if (el.halfLabel) {
      el.halfLabel.textContent = S.half === 1 ? '1RE MI-TEMPS' : '2E MI-TEMPS';
    }
    if (el.clock) el.clock.textContent = formatClock(S.timeLeft);
  }

  // ------------------------------------------------------------------ Boucle

  function updateMatch(dt) {
    S.elapsed += dt;
    if (S.screenShake > 0) {
      S.screenShake = Math.max(0, S.screenShake - dt * 1.7);
    }

    if (S.state === 'play') {
      S.timeLeft -= dt;
      if (S.timeLeft <= 0) {
        S.timeLeft = 0;
        updateHud();
        endHalf();
        updateCamera(dt);
        return;
      }
      updatePlayers(dt);
      updateBall(dt);
      updateHud();
    } else if (S.state === 'kickoff') {
      S.kickoffTimer -= dt;
      if (S.kickoffTimer <= 0) {
        S.state = 'play';
        if (!S.controlled) {
          const chaser = pickChaser(0);
          if (chaser) S.controlled = chaser;
        }
      }
    } else if (S.state === 'goal') {
      S.goalTimer -= dt;
      if (S.goalTimer <= 0) {
        afterGoal();
      }
    } else if (S.state === 'halftime') {
      S.goalTimer -= dt;
      if (S.goalTimer <= 0) {
        beginSecondHalf();
      }
    }

    updateCamera(dt);
  }

  function trackQuality(dt) {
    if (!S.renderer) return;
    S.qualityCooldown = Math.max(0, S.qualityCooldown - dt);
    if (dt <= 0) return;
    S.fpsSamples.push(1 / dt);
    if (S.fpsSamples.length > 120) S.fpsSamples.shift();
    if (S.fpsSamples.length < 60 || S.qualityCooldown > 0) return;
    const average = S.fpsSamples.reduce((sum, value) => sum + value, 0) / S.fpsSamples.length;
    if (average < 42 && S.pixelRatio > 1) {
      S.pixelRatio = 1;
      S.renderer.setPixelRatio(1);
      S.qualityCooldown = 5;
      S.fpsSamples.length = 0;
    }
  }

  function frame(now) {
    window.requestAnimationFrame(frame);
    if (!S.lastFrame) S.lastFrame = now;
    const dt = Math.min(0.05, Math.max(0.001, (now - S.lastFrame) / 1000));
    S.lastFrame = now;
    updateMatch(dt);
    trackQuality(dt);
    if (S.renderer && S.scene && S.camera) {
      S.renderer.render(S.scene, S.camera);
    }
  }

  // ------------------------------------------------------------------ Entrées

  function setStickVisual(dx, dy) {
    if (!el.knob) return;
    el.knob.style.transform = 'translate(' + dx.toFixed(1) + 'px, ' + dy.toFixed(1) + 'px)';
  }

  function updateStick(clientX, clientY) {
    const dx = clientX - input.stickCenterX;
    const dy = clientY - input.stickCenterY;
    const length = Math.hypot(dx, dy);
    const radius = input.stickRadius || 1;
    const clamped = Math.min(length, radius);
    const nx = length > 0 ? dx / length : 0;
    const ny = length > 0 ? dy / length : 0;
    input.z = (nx * clamped) / radius;
    input.x = (-ny * clamped) / radius;
    setStickVisual(nx * clamped * 0.62, ny * clamped * 0.62);
  }

  function resetStick() {
    input.stickId = null;
    input.x = 0;
    input.z = 0;
    setStickVisual(0, 0);
  }

  function bindInput() {
    if (el.stick) {
      el.stick.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        const rect = el.stick.getBoundingClientRect();
        input.stickId = event.pointerId;
        input.stickCenterX = rect.left + rect.width / 2;
        input.stickCenterY = rect.top + rect.height / 2;
        input.stickRadius = Math.max(18, rect.width / 2 - 12);
        try {
          el.stick.setPointerCapture(event.pointerId);
        } catch (_) {
          // Certaines WebView ne gèrent pas la capture : les événements globaux suffisent.
        }
        updateStick(event.clientX, event.clientY);
      });

      el.stick.addEventListener('pointermove', (event) => {
        if (input.stickId !== event.pointerId) return;
        event.preventDefault();
        updateStick(event.clientX, event.clientY);
      });

      ['pointerup', 'pointercancel', 'pointerleave'].forEach((name) => {
        el.stick.addEventListener(name, (event) => {
          if (input.stickId !== event.pointerId) return;
          resetStick();
        });
      });
    }

    const bindPress = (element, action) => {
      if (!element) return;
      element.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        action();
      });
      element.addEventListener('contextmenu', (event) => event.preventDefault());
    };

    bindPress(el.btnShoot, userShoot);
    bindPress(el.btnPass, userPass);

    if (el.btnSprint) {
      const start = (event) => {
        event.preventDefault();
        input.sprint = true;
      };
      const stop = (event) => {
        if (event) event.preventDefault();
        input.sprint = false;
      };
      el.btnSprint.addEventListener('pointerdown', start);
      ['pointerup', 'pointercancel', 'pointerleave'].forEach((name) => {
        el.btnSprint.addEventListener(name, stop);
      });
    }

    const exit = (event) => {
      if (event) event.preventDefault();
      exitGame();
    };
    if (el.btnExit) el.btnExit.addEventListener('click', exit);
    if (el.btnEndExit) el.btnEndExit.addEventListener('click', exit);

    if (el.btnStart) {
      el.btnStart.addEventListener('click', (event) => {
        event.preventDefault();
        startMatch();
      });
    }
    if (el.btnReplay) {
      el.btnReplay.addEventListener('click', (event) => {
        event.preventDefault();
        startMatch();
      });
    }

    if (el.btnPenalties && window.WLHost && typeof window.WLHost.postMessage === 'function') {
      setHidden(el.btnPenalties, false);
      el.btnPenalties.addEventListener('click', (event) => {
        event.preventDefault();
        postToHost({ type: 'penalties' });
      });
    }

    window.addEventListener('keydown', (event) => {
      keys[event.code] = true;
      if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.code)) {
        event.preventDefault();
      }
      if (event.repeat) return;
      if (event.code === 'Space') userShoot();
      if (event.code === 'KeyE' || event.code === 'KeyF') userPass();
      if (event.code === 'Escape') exitGame();
      if (event.code === 'Enter' && (S.state === 'menu' || S.state === 'ended')) startMatch();
    });

    window.addEventListener('keyup', (event) => {
      keys[event.code] = false;
    });

    window.addEventListener('blur', () => {
      Object.keys(keys).forEach((key) => {
        keys[key] = false;
      });
      input.sprint = false;
      resetStick();
    });
  }

  function bindViewport() {
    const resize = () => {
      if (!S.renderer || !S.camera) return;
      S.camera.aspect = window.innerWidth / Math.max(1, window.innerHeight);
      S.camera.updateProjectionMatrix();
      S.renderer.setSize(window.innerWidth, window.innerHeight, false);
    };
    window.addEventListener('resize', resize);
    window.addEventListener('orientationchange', () => setTimeout(resize, 240));
    document.addEventListener('visibilitychange', () => {
      S.lastFrame = performance.now();
      if (document.hidden) {
        resetStick();
        input.sprint = false;
      }
    });
    document.addEventListener('contextmenu', (event) => event.preventDefault());
  }

  // ------------------------------------------------------------------ Démarrage

  function boot() {
    try {
      initThree();
      addLights();
      buildPitch();
      buildStadium();
      createTeams();
      buildBall();
      bindInput();
      bindViewport();
      updateHud();
      updateCamera(1);

      window.WL = {
        start: function (options) {
          if (options && options.autoStart) startMatch();
        },
      };
      window.WLFootball = {
        start: startMatch,
        shoot: userShoot,
        pass: userPass,
        getState: function () {
          return S.state;
        },
      };

      S.lastFrame = performance.now();
      window.requestAnimationFrame(frame);
    } catch (error) {
      console.error('[football] démarrage impossible', error);
      const panel = el.startOverlay ? el.startOverlay.querySelector('.panel') : null;
      if (panel) {
        panel.innerHTML =
          '<div class="brand">WINNERLIFE <span>FOOTBALL</span></div>' +
          '<h1>3D INDISPONIBLE</h1>' +
          '<p>Ce téléphone ne peut pas afficher le match 3D. Active l’accélération ' +
          'matérielle ou utilise le défi tirs au but.</p>' +
          '<p style="font-size:11px;opacity:.6">' +
          String(error && error.message ? error.message : error) +
          '</p>' +
          '<button id="btnFailExit" class="btn ghost">QUITTER</button>';
        const failExit = $('btnFailExit');
        if (failExit) failExit.addEventListener('click', exitGame);
      }
    }
  }

  boot();
})();
