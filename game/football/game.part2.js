  // ------------------------------------------------------------------ Match

  function resetBall(x, z) {
    const ball = S.ball;
    ball.x = x || 0;
    ball.z = z || 0;
    ball.y = BALL_RADIUS;
    ball.vx = 0;
    ball.vy = 0;
    ball.vz = 0;
    ball.owner = null;
    ball.lastTouch = null;
    if (S.ballMesh) S.ballMesh.position.set(ball.x, 0, ball.z);
    if (S.ballSpin) S.ballSpin.rotation.set(0, 0, 0);
  }

  function placeTeams() {
    S.players.forEach((player) => {
      player.x = player.homeX;
      player.z = player.homeZ;
      player.heading = attackDir(player.team) > 0 ? Math.PI / 2 : -Math.PI / 2;
      player.stamina = 1;
      player.kickCooldown = 0;
      player.aiTimer = randomRange(0.4, 1.4);
      if (player.mesh) {
        player.mesh.position.set(player.x, 0, player.z);
        player.mesh.rotation.y = player.heading;
      }
    });
    resetBall(0, 0);
    S.controlled = null;
  }

  function createTeams() {
    S.players.length = 0;
    [0, 1].forEach((team) => {
      buildFormation(team).forEach((player) => {
        buildPlayerMesh(player);
        S.players.push(player);
      });
    });

    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.72, 0.84, 32),
      new THREE.MeshBasicMaterial({
        color: 0xe9c46a,
        transparent: true,
        opacity: 0.85,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.03;
    S.scene.add(ring);
    S.controlRing = ring;

    S.controlled = S.players.find((player) => player.team === 0 && !player.isKeeper);
  }

  function startHalf(half) {
    S.half = half;
    S.timeLeft = HALF_SECONDS;
    S.state = 'kickoff';
    S.kickoffTimer = 1.8;
    S.goalTimer = 0;
    placeTeams();
    updateHud();
    showToast(half === 1 ? 'COUP D’ENVOI' : 'SECONDE MI-TEMPS', 1600);
  }

  function startMatch() {
    S.score[0] = 0;
    S.score[1] = 0;
    S.half = 1;
    S.side = 1;
    S.state = 'kickoff';
    S.kickoffTimer = 1.8;
    S.goalTimer = 0;
    S.elapsed = 0;
    S.fpsSamples.length = 0;
    setHidden(el.startOverlay, true);
    setHidden(el.endOverlay, true);
    setHidden(el.hud, false);
    setHidden(el.controls, false);
    setHidden(el.goalBanner, true);
    placeTeams();
    updateCamera(1);
    updateHud();
    showToast('COUP D’ENVOI', 1600);
  }

  function endHalf() {
    if (S.half === 1) {
      S.state = 'halftime';
      S.goalTimer = 2.6;
      setHidden(el.controls, true);
      showToast('MI-TEMPS', 2400);
    } else {
      finishMatch();
    }
  }

  function finishMatch() {
    S.state = 'ended';
    setHidden(el.controls, true);
    const home = S.score[0];
    const away = S.score[1];
    if (el.endScore) el.endScore.textContent = home + ' — ' + away;
    if (el.endBrand) el.endBrand.textContent = 'COUP DE SIFFLET';
    if (el.endTitle) {
      el.endTitle.textContent = home > away ? 'VICTOIRE' : home < away ? 'DÉFAITE' : 'MATCH NUL';
    }
    if (el.endText) {
      if (home === away) {
        el.endText.textContent = 'Les deux équipes se quittent dos à dos. Rejoue pour forcer la décision.';
      } else if (home > away) {
        el.endText.textContent = 'Winner FC s’impose ' + home + ' - ' + away + '. Le public est en feu.';
      } else {
        el.endText.textContent = 'Arena Utd gagne ' + away + ' - ' + home + '. Prends ta revanche.';
      }
    }
    setHidden(el.endOverlay, false);
  }

  function beginSecondHalf() {
    S.side *= -1;
    S.players.forEach((player) => {
      player.homeX = -player.homeX;
      player.homeZ = -player.homeZ;
    });
    S.score[0] = S.score[0];
    startHalf(2);
  }

  function scoreGoal(team) {
    if (S.state !== 'play') return;
    S.score[team] += 1;
    S.lastScorer = team;
    S.state = 'goal';
    S.goalTimer = 2.8;
    S.screenShake = 0.55;
    S.goalFlash = 1;

    const scorer = TEAMS[team];
    if (el.goalTeam) el.goalTeam.textContent = scorer.name;
    setHidden(el.goalBanner, false);
    setHidden(el.controls, true);
    if (S.ball) {
      S.ball.owner = null;
      S.ball.vx = 0;
      S.ball.vz = 0;
    }
    updateHud();
  }

  function afterGoal() {
    setHidden(el.goalBanner, true);
    setHidden(el.controls, false);
    const concedingTeam = S.lastScorer === 0 ? 1 : 0;
    S.players.forEach((player) => {
      player.x = player.homeX;
      player.z = player.homeZ;
      player.kickCooldown = 0;
      player.aiTimer = randomRange(0.3, 1.1);
      if (player.mesh) player.mesh.position.set(player.x, 0, player.z);
    });
    // Le ballon est donné au camp qui a encaissé, au rond central.
    resetBall(0, concedingTeam === 0 ? -1.4 : 1.4);
    S.controlled = null;
    S.state = 'kickoff';
    S.kickoffTimer = 1.6;
    updateCamera(1);
  }

  // ------------------------------------------------------------------ Ballon

  function kickBall(player, dirX, dirZ, speed, lift) {
    const ball = S.ball;
    const length = Math.hypot(dirX, dirZ) || 1;
    ball.owner = null;
    ball.lastTouch = player ? player.team : null;
    ball.x = player ? player.x + (dirX / length) * 0.55 : ball.x;
    ball.z = player ? player.z + (dirZ / length) * 0.55 : ball.z;
    ball.vx = (dirX / length) * speed;
    ball.vz = (dirZ / length) * speed;
    ball.vy = lift || 0;
    if (player) player.kickCooldown = 0.42;
    if (S.ballSpin && speed > 6) S.ballSpin.rotation.z += 0.3;
  }

  function nearestOpponent(player, radius) {
    let best = null;
    let bestDistance = radius || Infinity;
    S.players.forEach((other) => {
      if (other.team === player.team) return;
      const gap = distance(player, other);
      if (gap < bestDistance) {
        bestDistance = gap;
        best = other;
      }
    });
    return best;
  }

  function nearestTeammate(player, forwardOnly) {
    let best = null;
    let bestScore = -Infinity;
    const direction = attackDir(player.team);
    const forwardX = Math.sin(player.heading) || direction;
    const forwardZ = Math.cos(player.heading);
    S.players.forEach((mate) => {
      if (mate === player || mate.team !== player.team) return;
      const dx = mate.x - player.x;
      const dz = mate.z - player.z;
      const gap = Math.hypot(dx, dz);
      if (gap < 0.8 || gap > 24) return;
      const alignment = (dx * forwardX + dz * forwardZ) / gap;
      if (forwardOnly && alignment < 0.05) return;
      const score = alignment * 2.4 + (mate.x - player.x) * direction * 0.08 - gap * 0.03;
      if (score > bestScore) {
        bestScore = score;
        best = mate;
      }
    });
    return best;
  }

  function tryPossession() {
    const ball = S.ball;
    if (ball.owner || ball.y > 1.2) return;
    const speed = Math.hypot(ball.vx, ball.vz);
    let best = null;
    let bestGap = 1.05;
    S.players.forEach((player) => {
      if (player.kickCooldown > 0) return;
      const gap = Math.hypot(player.x - ball.x, player.z - ball.z);
      const reach = player.isKeeper ? 1.45 : 0.98;
      if (gap < bestGap && gap < reach) {
        bestGap = gap;
        best = player;
      }
    });
    if (!best) return;
    // Un ballon trop rapide traverse le joueur sans être capté.
    if (speed > 17 && !best.isKeeper && Math.random() < 0.6) return;
    ball.owner = best;
    ball.vx = 0;
    ball.vz = 0;
    ball.vy = 0;
    ball.lastTouch = best.team;
    if (best.isKeeper) {
      best.aiTimer = 0.55;
      best.heading = attackDir(best.team) > 0 ? Math.PI / 2 : -Math.PI / 2;
    }
  }

  function tryTackle(dt) {
    const ball = S.ball;
    const owner = ball.owner;
    if (!owner) return;
    S.tackleTimer = Math.max(0, S.tackleTimer - dt);
    if (S.tackleTimer > 0) return;
    const challenger = nearestOpponent(owner, 1.15);
    if (!challenger) return;
    if (Math.random() < dt * 2.1) {
      ball.owner = challenger;
      ball.vx = 0;
      ball.vz = 0;
      ball.lastTouch = challenger.team;
      challenger.kickCooldown = 0.18;
      owner.kickCooldown = 0.45;
      S.tackleTimer = 0.7;
      S.screenShake = Math.max(S.screenShake, 0.16);
      showToast('BALLON RÉCUPÉRÉ', 900);
    }
  }

  function checkGoal() {
    const ball = S.ball;
    if (!ball || S.state !== 'play') return;
    const side = Math.sign(ball.x) || 1;
    if (Math.abs(ball.x) < PITCH.halfLength + 0.15) return;
    if (Math.abs(ball.z) > PITCH.goalHalfWidth - BALL_RADIUS * 0.2) return;
    if (ball.y > PITCH.goalHeight) return;
    const team = side === 1 ? 0 : 1;
    if (S.side === -1) {
      // En seconde période, Winner FC attaque vers -x.
      scoreGoal(side === 1 ? 1 : 0);
    } else {
      scoreGoal(team);
    }
    if (S.ballMesh) S.ballMesh.position.set(ball.x, 0, ball.z);
  }

  function updateBall(dt) {
    const ball = S.ball;
    if (!ball) return;

    if (ball.owner) {
      const owner = ball.owner;
      const ahead = owner.isKeeper ? 0.5 : 0.62;
      const targetX = owner.x + Math.sin(owner.heading) * ahead;
      const targetZ = owner.z + Math.cos(owner.heading) * ahead;
      ball.x = damp(ball.x, targetX, 22, dt);
      ball.z = damp(ball.z, targetZ, 22, dt);
      ball.y = BALL_RADIUS;
      ball.vx = 0;
      ball.vy = 0;
      ball.vz = 0;
      tryTackle(dt);
    } else {
      ball.x += ball.vx * dt;
      ball.z += ball.vz * dt;
      ball.y += ball.vy * dt;
      if (ball.y > BALL_RADIUS) {
        ball.vy -= 20 * dt;
      }
      if (ball.y < BALL_RADIUS) {
        ball.y = BALL_RADIUS;
        ball.vy = Math.abs(ball.vy) > 1.6 ? -ball.vy * 0.42 : 0;
      }

      const damping = Math.exp(-1.05 * dt);
      ball.vx *= damping;
      ball.vz *= damping;
      if (Math.hypot(ball.vx, ball.vz) < 0.06) {
        ball.vx = 0;
        ball.vz = 0;
      }

      // Rebonds sur les lignes de touche.
      const limitZ = PITCH.halfWidth - BALL_RADIUS;
      if (ball.z > limitZ) {
        ball.z = limitZ;
        ball.vz = -Math.abs(ball.vz) * 0.68;
      } else if (ball.z < -limitZ) {
        ball.z = -limitZ;
        ball.vz = Math.abs(ball.vz) * 0.68;
      }

      const inGoalMouth = Math.abs(ball.z) < PITCH.goalHalfWidth - BALL_RADIUS * 0.3;
      const limitX = PITCH.halfLength - BALL_RADIUS;
      if (!inGoalMouth) {
        if (ball.x > limitX) {
          ball.x = limitX;
          ball.vx = -Math.abs(ball.vx) * 0.68;
        } else if (ball.x < -limitX) {
          ball.x = -limitX;
          ball.vx = Math.abs(ball.vx) * 0.68;
        }
      } else if (Math.abs(ball.x) > PITCH.halfLength + PITCH.goalDepth - BALL_RADIUS) {
        ball.x = Math.sign(ball.x) * (PITCH.halfLength + PITCH.goalDepth - BALL_RADIUS);
        ball.vx *= -0.25;
      }

      tryPossession();
      checkGoal();
    }

    if (S.ballMesh) {
      S.ballMesh.position.set(ball.x, ball.y, ball.z);
      const speed = Math.hypot(ball.vx, ball.vz);
      if (S.ballSpin && speed > 0.5) {
        S.ballSpin.rotation.z -= speed * dt * 1.6;
        S.ballSpin.rotation.x += ball.vz * dt * 1.2;
      }
    }
  }

  // ------------------------------------------------------------------ Joueurs

  function movePlayer(player, targetX, targetZ, speed, dt) {
    const dx = targetX - player.x;
    const dz = targetZ - player.z;
    const gap = Math.hypot(dx, dz);
    if (gap < 0.06) return false;
    const step = Math.min(gap, speed * dt);
    player.x += (dx / gap) * step;
    player.z += (dz / gap) * step;
    player.heading = Math.atan2(dx, dz);
    return true;
  }

  function clampToPitch(player) {
    const margin = player.isKeeper ? 0.9 : 0.6;
    player.x = clamp(player.x, -PITCH.halfLength + margin, PITCH.halfLength - margin);
    player.z = clamp(player.z, -PITCH.halfWidth + margin, PITCH.halfWidth - margin);
  }

  function keeperTarget(player) {
    const goalX = ownGoalX(player.team);
    const attack = attackDir(player.team);
    const ball = S.ball;
    const threat = Math.abs(ball.x - goalX) < 11;
    const rush = !ball.owner && Math.hypot(ball.x - goalX, ball.z) < 4.6;
    let targetX = goalX + attack * (rush ? 2.6 : 0.7);
    let targetZ = clamp(ball.z * (threat ? 0.9 : 0.5), -PITCH.goalHalfWidth + 0.5, PITCH.goalHalfWidth - 0.5);
    if (ball.owner && ball.owner.team === player.team) {
      targetX = goalX + attack * 0.8;
      targetZ = clamp(ball.z * 0.35, -2.4, 2.4);
    }
    return { x: targetX, z: targetZ };
  }

  function aiShoot(player) {
    const goalX = opponentGoalX(player.team);
    const targetZ = randomRange(-PITCH.goalHalfWidth + 0.6, PITCH.goalHalfWidth - 0.6);
    const dx = goalX - player.x;
    const dz = targetZ - player.z;
    kickBall(player, dx, dz, randomRange(19, 25), player.z > 0 ? 0.6 : 0.2);
    S.screenShake = Math.max(S.screenShake, 0.12);
  }

  function aiPass(player) {
    const mate = nearestTeammate(player, false);
    if (!mate) return;
    const lead = 0.55;
    const targetX = mate.x + Math.sin(mate.heading) * lead;
    const targetZ = mate.z + Math.cos(mate.heading) * lead;
    const dx = targetX - player.x;
    const dz = targetZ - player.z;
    const gap = Math.hypot(dx, dz);
    kickBall(player, dx, dz, clamp(9 + gap * 0.85, 10, 19), 0.1);
  }

  function updateKeeper(player, dt) {
    if (S.ball.owner === player) {
      player.aiTimer -= dt;
      const target = keeperTarget(player);
      movePlayer(player, target.x, target.z, player.speed * 0.5, dt);
      if (player.aiTimer <= 0) {
        const mate = nearestTeammate(player, false);
        if (mate) {
          const dx = mate.x - player.x;
          const dz = mate.z - player.z;
          const gap = Math.hypot(dx, dz) || 1;
          kickBall(player, dx / gap, dz / gap, clamp(16, 12, 22), 1.6);
        } else {
          kickBall(player, attackDir(player.team), randomRange(-0.5, 0.5), 20, 2);
        }
        player.aiTimer = 1.2;
      }
      return;
    }

    const target = keeperTarget(player);
    const gap = Math.hypot(target.x - player.x, target.z - player.z);
    const speed = gap > 3 ? player.speed * 1.15 : player.speed;
    movePlayer(player, target.x, target.z, speed, dt);

    const ball = S.ball;
    if (!ball.owner) {
      const gapToBall = Math.hypot(ball.x - player.x, ball.z - player.z);
      const goalSign = Math.sign(ownGoalX(player.team));
      const incoming = Math.abs(ball.vx) > 4 && Math.sign(ball.vx) === goalSign;
      if (gapToBall < 1.5 && incoming) {
        ball.vx *= -0.32;
        ball.vz = randomRange(-5.5, 5.5);
        ball.vy = 0.5;
        ball.lastTouch = player.team;
        player.kickCooldown = 0.4;
        S.screenShake = Math.max(S.screenShake, 0.2);
        showToast('ARRÊT DU GARDIEN', 1100);
      }
    }
  }

  function updateOutfield(player, dt, chaser) {
    const ball = S.ball;
    const attack = attackDir(player.team);
    const goalX = opponentGoalX(player.team);

    if (ball.owner === player) {
      const goalZ = randomRange(-1.6, 1.6);
      const dx = goalX - player.x;
      const dz = goalZ - player.z;
      const gap = Math.hypot(dx, dz) || 1;
      const speed = player.speed * (0.94 + player.stamina * 0.08);
      movePlayer(player, player.x + (dx / gap) * 6, player.z + (dz / gap) * 6, speed, dt);

      player.aiTimer -= dt;
      const inRange = Math.abs(goalX - player.x) < 15;
      if (inRange && (player.aiTimer <= 0 || Math.abs(goalX - player.x) < 8.5)) {
        const opponent = nearestOpponent(player, 1.6);
        if (opponent && Math.abs(goalX - player.x) > 6 && Math.random() < 0.5) {
          aiPass(player);
        } else {
          aiShoot(player);
        }
        player.aiTimer = randomRange(1.1, 2.2);
      } else if (player.aiTimer <= 0) {
        if (Math.random() < 0.22) aiPass(player);
        player.aiTimer = randomRange(0.8, 1.6);
      }
      return;
    }

    if (chaser && !ball.owner) {
      const lead = 0.32;
      const targetX = ball.x + ball.vx * lead;
      const targetZ = ball.z + ball.vz * lead;
      movePlayer(player, targetX, targetZ, player.speed * 1.06, dt);
      return;
    }

    if (ball.owner && ball.owner.team === player.team) {
      const supporterX = player.homeX + ball.x * 0.24 + attack * 2.2;
      const supporterZ = player.homeZ + ball.z * 0.2;
      movePlayer(player, clamp(supporterX, -15, 15), clamp(supporterZ, -10.5, 10.5), player.speed * 0.92, dt);
      return;
    }

    if (ball.owner && ball.owner.team !== player.team) {
      if (chaser) {
        movePlayer(player, ball.owner.x, ball.owner.z, player.speed, dt);
      } else {
        const backX = player.homeX - attack * 2.4;
        const backZ = player.homeZ + (ball.z - player.homeZ) * 0.22;
        movePlayer(player, clamp(backX, -15.5, 15.5), clamp(backZ, -10.5, 10.5), player.speed * 0.9, dt);
      }
      return;
    }

    const formationX = player.homeX + ball.x * 0.34;
    const formationZ = player.homeZ + ball.z * 0.26;
    const targetX = clamp(formationX, -15.5, 15.5);
    const targetZ = clamp(formationZ, -10.5, 10.5);
    movePlayer(player, targetX, targetZ, player.speed * 0.9, dt);
  }

  function pickChaser(team) {
    let best = null;
    let bestGap = Infinity;
    const ball = S.ball;
    S.players.forEach((player) => {
      if (player.team !== team || player.isKeeper) return;
      const gap = Math.hypot(player.x - ball.x, player.z - ball.z);
      if (gap < bestGap) {
        bestGap = gap;
        best = player;
      }
    });
    return best;
  }

  function updateControlledPlayer() {
    const ball = S.ball;
    if (ball.owner && ball.owner.team === 0 && !ball.owner.isKeeper) {
      S.controlled = ball.owner;
      return;
    }
    let best = null;
    let bestGap = Infinity;
    S.players.forEach((player) => {
      if (player.team !== 0 || player.isKeeper) return;
      const gap = Math.hypot(player.x - ball.x, player.z - ball.z);
      if (gap < bestGap) {
        bestGap = gap;
        best = player;
      }
    });
    if (best) S.controlled = best;
  }

  function userMove(dt) {
    const player = S.controlled;
    if (!player) return;
    let forward = input.x;
    let strafe = input.z;
    if (Math.abs(forward) < 0.02 && Math.abs(strafe) < 0.02) {
      const up = keys.KeyW || keys.ArrowUp;
      const down = keys.KeyS || keys.ArrowDown;
      const left = keys.KeyA || keys.ArrowLeft;
      const right = keys.KeyD || keys.ArrowRight;
      forward = (up ? 1 : 0) - (down ? 1 : 0);
      strafe = (right ? 1 : 0) - (left ? 1 : 0);
      const length = Math.hypot(forward, strafe);
      if (length > 1) {
        forward /= length;
        strafe /= length;
      }
    }
    const magnitude = Math.hypot(forward, strafe);
    if (magnitude < 0.05) {
      player.stamina = Math.min(1, player.stamina + dt * 0.22);
      return;
    }
    const sprinting = input.sprint || keys.ShiftLeft || keys.ShiftRight;
    const wantsSprint = sprinting && player.stamina > 0.08;
    const speed = player.speed * (wantsSprint ? 1.42 : 1) * (0.92 + player.stamina * 0.08);
    const dirX = forward * S.side;
    const dirZ = strafe * S.side;
    const length = Math.hypot(dirX, dirZ) || 1;
    player.x += (dirX / length) * speed * dt;
    player.z += (dirZ / length) * speed * dt;
    player.heading = Math.atan2(dirX, dirZ);
    if (wantsSprint) {
      player.stamina = Math.max(0, player.stamina - dt * 0.33);
    } else {
      player.stamina = Math.min(1, player.stamina + dt * 0.16);
    }
  }

  function separatePlayers() {
    for (let i = 0; i < S.players.length; i += 1) {
      for (let j = i + 1; j < S.players.length; j += 1) {
        const a = S.players[i];
        const b = S.players[j];
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const gap = Math.hypot(dx, dz);
        const minGap = PLAYER_RADIUS * 1.7;
        if (gap > 0.0001 && gap < minGap) {
          const push = (minGap - gap) * 0.5;
          a.x -= (dx / gap) * push;
          a.z -= (dz / gap) * push;
          b.x += (dx / gap) * push;
          b.z += (dz / gap) * push;
        }
      }
    }
  }

  function updatePlayers(dt) {
    updateControlledPlayer();
    userMove(dt);

    const chaserHome = pickChaser(0);
    const chaserAway = pickChaser(1);

    S.players.forEach((player) => {
      player.kickCooldown = Math.max(0, player.kickCooldown - dt);

      if (player === S.controlled && player.team === 0) {
        // Le joueur contrôlé est déjà déplacé par le joystick.
      } else if (player.isKeeper) {
        updateKeeper(player, dt);
      } else {
        const chaser = player.team === 0 ? chaserHome : chaserAway;
        updateOutfield(player, dt, player === chaser);
      }

      clampToPitch(player);
    });

    separatePlayers();

    S.players.forEach((player) => {
      if (!player.mesh) return;
      const moved = Math.hypot(player.mesh.position.x - player.x, player.mesh.position.z - player.z);
      player.mesh.position.x = damp(player.mesh.position.x, player.x, 18, dt);
      player.mesh.position.z = damp(player.mesh.position.z, player.z, 18, dt);
      player.mesh.rotation.y = damp(player.mesh.rotation.y, player.heading, 14, dt);
      const bob = moved > 0.02 ? Math.abs(Math.sin(S.elapsed * 11 + player.index)) * 0.05 : 0;
      player.mesh.position.y = damp(player.mesh.position.y, bob, 12, dt);
    });

    if (S.controlRing) {
      const target = S.controlled;
      S.controlRing.visible = !!target && S.state === 'play';
      if (target) {
        S.controlRing.position.set(target.x, 0.03, target.z);
      }
    }
  }

  // ------------------------------------------------------------------ Actions

  function userShoot() {
    if (S.state !== 'play') return;
    const player = S.controlled;
    if (!player || S.ball.owner !== player) {
      showToast('RÉCUPÈRE LE BALLON', 900);
      return;
    }
    const goalX = opponentGoalX(0);
    const targetZ = clamp(input.z * S.side * 2.4 + randomRange(-0.7, 0.7), -PITCH.goalHalfWidth + 0.5, PITCH.goalHalfWidth - 0.5);
    const dx = goalX - player.x;
    const dz = targetZ - player.z;
    const gap = Math.hypot(dx, dz) || 1;
    const power = clamp(17 + gap * 0.55, 18, 27);
    kickBall(player, dx / gap, dz / gap, power, 0.4);
    S.screenShake = Math.max(S.screenShake, 0.2);
    showToast('TIR', 700);
  }

  function userPass() {
    if (S.state !== 'play') return;
    const player = S.controlled;
    if (!player || S.ball.owner !== player) {
      showToast('RÉCUPÈRE LE BALLON', 900);
      return;
    }
    const mate = nearestTeammate(player, true) || nearestTeammate(player, false);
    if (!mate) {
      showToast('AUCUN PARTENAIRE', 900);
      return;
    }
    const dx = mate.x - player.x;
    const dz = mate.z - player.z;
    const gap = Math.hypot(dx, dz) || 1;
    kickBall(player, dx / gap, dz / gap, clamp(9 + gap * 0.9, 10, 21), 0.15);
    showToast('PASSE', 700);
  }
