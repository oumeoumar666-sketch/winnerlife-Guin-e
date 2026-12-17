'use strict';

// Modèles 3D low-poly détaillés partagés entre la course et la vitrine.
// Aucune dépendance réseau : uniquement Three.js (global THREE).
//
// Repère commun : l'avant du véhicule pointe vers +Z, les roues touchent Y=0.
// L'échelle reste proche de l'ancien modèle pour ne pas modifier la physique
// ni le placement sur la grille.
(function () {
  function material(options) {
    return new THREE.MeshStandardMaterial(options);
  }

  function box(w, h, d, mat, x, y, z) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    if (x !== undefined) mesh.position.set(x, y, z);
    return mesh;
  }

  function cylinder(radiusTop, radiusBottom, height, segments, mat, x, y, z) {
    const mesh = new THREE.Mesh(
      new THREE.CylinderGeometry(radiusTop, radiusBottom, height, segments),
      mat,
    );
    if (x !== undefined) mesh.position.set(x, y, z);
    return mesh;
  }

  function sphere(radius, mat, x, y, z) {
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 18, 14), mat);
    if (x !== undefined) mesh.position.set(x, y, z);
    return mesh;
  }

  function addWheel(group, { x, y, z, radius, width, tyre, rim, accent, disc, cover }) {
    const tyreMesh = cylinder(radius, radius, width, 20, tyre, x, y, z);
    tyreMesh.rotation.z = Math.PI / 2;
    group.add(tyreMesh);

    const rimMesh = cylinder(radius * 0.54, radius * 0.54, width + 0.014, 14, rim, x, y, z);
    rimMesh.rotation.z = Math.PI / 2;
    group.add(rimMesh);

    const hub = cylinder(radius * 0.16, radius * 0.16, width + 0.03, 8, accent, x, y, z);
    hub.rotation.z = Math.PI / 2;
    group.add(hub);

    const brake = cylinder(radius * 0.3, radius * 0.3, width + 0.05, 12, disc, x, y, z);
    brake.rotation.z = Math.PI / 2;
    group.add(brake);

    const caliper = box(radius * 0.15, radius * 0.3, radius * 0.11, accent, x, y + radius * 0.34, z);
    group.add(caliper);

    if (cover) {
      // Enjoliveur aérodynamique côté extérieur.
      const side = Math.sign(x) || 1;
      const discCover = cylinder(radius * 0.64, radius * 0.64, 0.018, 18, cover, x + side * (width / 2 + 0.012), y, z);
      discCover.rotation.z = Math.PI / 2;
      group.add(discCover);
    }
  }

  function labelTexture(main, sub, color, accent) {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 256;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (color) {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.fillStyle = accent || '#0b0712';
    ctx.font = '900 128px Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(main || ''), 256, 106);
    ctx.font = '800 32px Arial, sans-serif';
    ctx.fillText(String(sub || 'WINNERLIFE'), 256, 200);
    const texture = new THREE.CanvasTexture(canvas);
    if (THREE.sRGBEncoding !== undefined) texture.encoding = THREE.sRGBEncoding;
    texture.needsUpdate = true;
    return texture;
  }

  function createF1(options) {
    const color = options.color || '#E10600';
    const accent = options.accent || '#F6DF9B';
    const number = options.number ?? 7;
    const name = options.name || 'WINNERLIFE';

    const bodyMat = material({ color, metalness: 0.55, roughness: 0.28 });
    const accentMat = material({
      color: accent,
      metalness: 0.35,
      roughness: 0.32,
      emissive: accent,
      emissiveIntensity: 0.05,
    });
    const darkMat = material({ color: 0x0a0910, metalness: 0.3, roughness: 0.52 });
    const carbonMat = material({ color: 0x15111d, metalness: 0.6, roughness: 0.34 });
    const tyreMat = material({ color: 0x07070a, metalness: 0.02, roughness: 0.96 });
    const rimMat = material({
      color: accent,
      metalness: 0.85,
      roughness: 0.22,
      emissive: accent,
      emissiveIntensity: 0.12,
    });
    const discMat = material({ color: 0x3a3345, metalness: 0.9, roughness: 0.38 });
    const glassMat = material({
      color: 0x1a2230,
      metalness: 0.9,
      roughness: 0.12,
      transparent: true,
      opacity: 0.78,
    });
    const glowMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(accent),
      transparent: true,
      opacity: 0.42,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });

    const group = new THREE.Group();
    group.name = 'f1';

    // Plancher et fond plat.
    group.add(box(1.02, 0.045, 2.5, carbonMat, 0, 0.16, -0.05));
    group.add(box(1.16, 0.035, 0.5, carbonMat, 0, 0.17, 1.12));

    // Monocoque effilée : arrière large, avant étroit.
    const rearBody = box(0.54, 0.27, 1.35, bodyMat, 0, 0.36, -0.3);
    group.add(rearBody);
    const midBody = box(0.43, 0.22, 0.72, bodyMat, 0, 0.35, 0.55);
    group.add(midBody);
    const nose = cylinder(0.055, 0.16, 0.9, 10, bodyMat, 0, 0.34, 1.28);
    nose.rotation.x = Math.PI / 2;
    group.add(nose);
    const noseTip = cylinder(0.035, 0.055, 0.28, 8, accentMat, 0, 0.34, 1.84);
    noseTip.rotation.x = Math.PI / 2;
    group.add(noseTip);

    // Capot moteur galbé et entrée d'air.
    const cover = sphere(0.28, bodyMat, 0, 0.48, -0.58);
    cover.scale.set(0.72, 0.58, 1.9);
    group.add(cover);
    const spine = box(0.15, 0.08, 0.75, accentMat, 0, 0.63, -0.55);
    group.add(spine);
    const airbox = cylinder(0.1, 0.14, 0.18, 10, darkMat, 0, 0.72, 0.02);
    airbox.rotation.x = Math.PI / 3;
    group.add(airbox);

    // Aileron avant compact.
    const frontWing = box(1.56, 0.04, 0.36, accentMat, 0, 0.12, 1.86);
    group.add(frontWing);
    const frontFlap = box(1.3, 0.035, 0.22, carbonMat, 0, 0.18, 1.74);
    frontFlap.rotation.x = -0.18;
    group.add(frontFlap);
    for (const side of [-1, 1]) {
      group.add(box(0.035, 0.2, 0.42, accentMat, side * 0.79, 0.15, 1.84));
      group.add(box(0.03, 0.12, 0.28, carbonMat, side * 0.66, 0.2, 1.7));
    }

    // Aileron arrière et dérive.
    group.add(box(1.34, 0.045, 0.4, accentMat, 0, 0.88, -1.26));
    const rearFlap = box(1.24, 0.035, 0.26, carbonMat, 0, 0.93, -1.2);
    rearFlap.rotation.x = 0.14;
    group.add(rearFlap);
    for (const side of [-1, 1]) {
      group.add(box(0.04, 0.42, 0.46, accentMat, side * 0.67, 0.82, -1.25));
      group.add(box(0.055, 0.42, 0.16, carbonMat, side * 0.27, 0.68, -1.06));
    }
    group.add(box(0.06, 0.28, 0.2, carbonMat, 0, 0.7, -1.02));

    // Cockpit, halo et pilote.
    group.add(box(0.34, 0.14, 0.58, darkMat, 0, 0.53, 0.14));
    const halo = new THREE.Mesh(
      new THREE.TorusGeometry(0.24, 0.028, 8, 24, Math.PI),
      accentMat,
    );
    halo.rotation.x = Math.PI / 2;
    halo.rotation.z = Math.PI;
    halo.position.set(0, 0.67, 0.16);
    group.add(halo);
    group.add(cylinder(0.025, 0.025, 0.26, 8, accentMat, 0, 0.58, 0.4));
    const helmet = sphere(0.115, accentMat, 0, 0.57, 0.12);
    group.add(helmet);
    const visor = new THREE.Mesh(
      new THREE.SphereGeometry(0.117, 16, 8, 0, Math.PI * 2, 0, Math.PI * 0.48),
      glassMat,
    );
    visor.rotation.x = Math.PI / 2;
    visor.rotation.z = Math.PI;
    visor.position.set(0, 0.575, 0.19);
    group.add(visor);
    for (const side of [-1, 1]) {
      group.add(box(0.14, 0.06, 0.09, bodyMat, side * 0.28, 0.56, 0.36));
      group.add(box(0.025, 0.1, 0.025, carbonMat, side * 0.22, 0.51, 0.36));
    }

    // Pontons et écopes.
    for (const side of [-1, 1]) {
      const pod = sphere(0.24, bodyMat, side * 0.34, 0.36, -0.2);
      pod.scale.set(0.9, 0.62, 2.0);
      group.add(pod);
      group.add(box(0.16, 0.16, 0.34, darkMat, side * 0.38, 0.42, 0.22));
      group.add(box(0.025, 0.07, 0.6, accentMat, side * 0.5, 0.3, -0.2));
      // Bargeboards.
      group.add(box(0.02, 0.16, 0.28, carbonMat, side * 0.28, 0.26, 0.62));
    }

    // Diffuseur et feu arrière.
    group.add(box(0.92, 0.04, 0.4, carbonMat, 0, 0.2, -1.4));
    group.add(box(0.8, 0.13, 0.24, darkMat, 0, 0.24, -1.46));
    const rearLight = box(
      0.14,
      0.06,
      0.05,
      new THREE.MeshBasicMaterial({ color: 0xff2b3f }),
      0,
      0.58,
      -1.52,
    );
    group.add(rearLight);

    // Roues et suspensions.
    for (const side of [-1, 1]) {
      addWheel(group, {
        x: side * 0.6,
        y: 0.28,
        z: 1.22,
        radius: 0.28,
        width: 0.23,
        tyre: tyreMat,
        rim: rimMat,
        accent: accentMat,
        disc: discMat,
        cover: bodyMat,
      });
      addWheel(group, {
        x: side * 0.63,
        y: 0.31,
        z: -1.1,
        radius: 0.31,
        width: 0.28,
        tyre: tyreMat,
        rim: rimMat,
        accent: accentMat,
        disc: discMat,
        cover: bodyMat,
      });

      const armFront = box(0.42, 0.03, 0.055, carbonMat, side * 0.44, 0.34, 1.12);
      armFront.rotation.z = side * 0.12;
      group.add(armFront);
      const armRear = box(0.44, 0.035, 0.06, carbonMat, side * 0.46, 0.37, -1.0);
      armRear.rotation.z = side * -0.1;
      group.add(armRear);
      group.add(box(0.035, 0.24, 0.05, carbonMat, side * 0.58, 0.23, 1.03));
      group.add(box(0.035, 0.28, 0.06, carbonMat, side * 0.61, 0.26, -0.9));
      // Biellette de direction.
      group.add(box(0.02, 0.02, 0.28, accentMat, side * 0.58, 0.37, 1.22));
    }

    // Numéro sur le capot et le museau.
    const texture = labelTexture(number, name, null, accent);
    const decal = new THREE.Mesh(
      new THREE.PlaneGeometry(0.42, 0.21),
      new THREE.MeshBasicMaterial({ map: texture, transparent: true }),
    );
    decal.rotation.x = -Math.PI / 2;
    decal.rotation.z = Math.PI;
    decal.position.set(0, 0.64, 0.42);
    group.add(decal);

    const noseDecal = new THREE.Mesh(
      new THREE.PlaneGeometry(0.24, 0.12),
      new THREE.MeshBasicMaterial({ map: texture, transparent: true }),
    );
    noseDecal.rotation.x = -Math.PI / 2;
    noseDecal.position.set(0, 0.41, 1.16);
    group.add(noseDecal);

    // Halo lumineux au sol.
    const glow = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 4.1), glowMat);
    glow.rotation.x = -Math.PI / 2;
    glow.position.y = 0.012;
    group.add(glow);

    return group;
  }

  function createMoto(options) {
    const color = options.color || '#00A0DE';
    const accent = options.accent || '#F6DF9B';
    const number = options.number ?? 21;
    const name = options.name || 'WINNERLIFE';

    const bodyMat = material({ color, metalness: 0.48, roughness: 0.28 });
    const accentMat = material({
      color: accent,
      metalness: 0.4,
      roughness: 0.3,
      emissive: accent,
      emissiveIntensity: 0.05,
    });
    const darkMat = material({ color: 0x0a0910, metalness: 0.35, roughness: 0.48 });
    const carbonMat = material({ color: 0x17131f, metalness: 0.62, roughness: 0.32 });
    const tyreMat = material({ color: 0x07070a, metalness: 0.02, roughness: 0.96 });
    const rimMat = material({
      color: accent,
      metalness: 0.85,
      roughness: 0.24,
      emissive: accent,
      emissiveIntensity: 0.12,
    });
    const discMat = material({ color: 0x3a3345, metalness: 0.9, roughness: 0.4 });
    const glassMat = material({
      color: 0x27405a,
      metalness: 0.75,
      roughness: 0.12,
      transparent: true,
      opacity: 0.58,
    });
    const glowMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(accent),
      transparent: true,
      opacity: 0.38,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });

    const group = new THREE.Group();
    group.name = 'moto';

    // Roues.
    for (const [z, radius, width] of [[0.82, 0.33, 0.16], [-0.8, 0.35, 0.2]]) {
      const tyre = cylinder(radius, radius, width, 22, tyreMat, 0, radius, z);
      tyre.rotation.z = Math.PI / 2;
      group.add(tyre);
      const rim = cylinder(radius * 0.58, radius * 0.58, width + 0.01, 14, rimMat, 0, radius, z);
      rim.rotation.z = Math.PI / 2;
      group.add(rim);
      const hub = cylinder(radius * 0.15, radius * 0.15, width + 0.03, 8, accentMat, 0, radius, z);
      hub.rotation.z = Math.PI / 2;
      group.add(hub);
      const disc = cylinder(radius * 0.42, radius * 0.42, width + 0.045, 14, discMat, 0, radius, z);
      disc.rotation.z = Math.PI / 2;
      group.add(disc);
    }

    // Fourche avant et guidon.
    for (const side of [-1, 1]) {
      const fork = cylinder(0.03, 0.042, 0.8, 10, rimMat, side * 0.11, 0.6, 0.68);
      fork.rotation.x = -0.36;
      group.add(fork);
    }
    group.add(box(0.26, 0.06, 0.14, carbonMat, 0, 0.92, 0.55));
    for (const side of [-1, 1]) {
      const bar = cylinder(0.024, 0.024, 0.3, 8, darkMat, side * 0.23, 0.99, 0.53);
      bar.rotation.z = Math.PI / 2;
      group.add(bar);
      group.add(box(0.06, 0.05, 0.1, accentMat, side * 0.38, 0.99, 0.53));
    }

    // Bras oscillant.
    for (const side of [-1, 1]) {
      const arm = box(0.06, 0.08, 0.92, carbonMat, side * 0.19, 0.42, -0.38);
      arm.rotation.x = 0.14;
      group.add(arm);
    }
    group.add(box(0.3, 0.26, 1.05, bodyMat, 0, 0.68, -0.08));

    // Réservoir, selle et boucle arrière.
    const tank = sphere(0.28, bodyMat, 0, 0.86, 0.16);
    tank.scale.set(1.0, 0.58, 1.3);
    group.add(tank);
    group.add(box(0.26, 0.08, 0.42, darkMat, 0, 0.85, -0.4));
    const tail = new THREE.Mesh(new THREE.ConeGeometry(0.18, 0.55, 10), bodyMat);
    tail.rotation.x = -Math.PI / 2;
    tail.position.set(0, 0.9, -0.72);
    group.add(tail);
    group.add(box(0.22, 0.035, 0.2, accentMat, 0, 0.95, -0.94));

    // Carénage, museau et bulle.
    const fairing = new THREE.Mesh(new THREE.ConeGeometry(0.32, 0.9, 12), bodyMat);
    fairing.rotation.x = -Math.PI / 2;
    fairing.position.set(0, 0.69, 0.54);
    group.add(fairing);
    const nose = new THREE.Mesh(new THREE.ConeGeometry(0.22, 0.38, 10), accentMat);
    nose.rotation.x = -Math.PI / 2;
    nose.position.set(0, 0.69, 1.05);
    group.add(nose);
    const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.3, 0.28), glassMat);
    screen.rotation.x = -0.55;
    screen.position.set(0, 0.96, 0.6);
    screen.material.side = THREE.DoubleSide;
    group.add(screen);

    // Flancs et striping.
    for (const side of [-1, 1]) {
      const flank = box(0.045, 0.34, 0.62, bodyMat, side * 0.22, 0.6, 0.42);
      flank.rotation.y = side * -0.08;
      group.add(flank);
      group.add(box(0.018, 0.08, 0.46, accentMat, side * 0.245, 0.56, 0.42));
    }

    // Échappement.
    const exhaust = cylinder(0.05, 0.068, 0.5, 10, rimMat, 0.25, 0.5, -0.48);
    exhaust.rotation.x = Math.PI / 2;
    group.add(exhaust);

    // Pilote stylisé, penché dans le carénage.
    const rider = new THREE.Group();
    const leather = material({ color: 0x111018, roughness: 0.5 });
    const torso = box(0.28, 0.46, 0.32, leather, 0, 1.12, -0.08);
    torso.rotation.x = -0.34;
    rider.add(torso);
    const helmet = sphere(0.19, bodyMat, 0, 1.4, 0.1);
    rider.add(helmet);
    const visor = new THREE.Mesh(
      new THREE.SphereGeometry(0.192, 16, 8, 0, Math.PI * 2, 0, Math.PI * 0.45),
      glassMat,
    );
    visor.rotation.x = Math.PI / 2;
    visor.position.set(0, 1.42, 0.16);
    rider.add(visor);
    for (const side of [-1, 1]) {
      const arm = cylinder(0.05, 0.05, 0.42, 8, leather, side * 0.18, 1.1, 0.22);
      arm.rotation.x = 1.02;
      arm.rotation.z = side * 0.18;
      rider.add(arm);
      const leg = cylinder(0.065, 0.065, 0.46, 8, leather, side * 0.24, 0.88, -0.26);
      leg.rotation.x = 0.85;
      rider.add(leg);
      const boot = box(0.11, 0.1, 0.23, accentMat, side * 0.28, 0.6, -0.02);
      rider.add(boot);
    }
    group.add(rider);

    // Numéro sur le carénage.
    const texture = labelTexture(number, name, null, accent);
    const decal = new THREE.Mesh(
      new THREE.PlaneGeometry(0.3, 0.17),
      new THREE.MeshBasicMaterial({ map: texture, transparent: true }),
    );
    decal.position.set(0, 0.73, 0.9);
    decal.rotation.x = -0.2;
    group.add(decal);

    const glow = new THREE.Mesh(new THREE.PlaneGeometry(2.1, 3.4), glowMat);
    glow.rotation.x = -Math.PI / 2;
    glow.position.y = 0.012;
    group.add(glow);

    return group;
  }

  /**
   * Blindage « course à la mort » : rambarde d’éperons, plaques latérales,
   * cage de cockpit, barre de phares et épines arrière. Ajouté par-dessus la
   * F1 classique uniquement en mode combat (la vitrine reste intacte).
   */
  function addArmor(group, options) {
    const armorMat = material({ color: 0x3c3c46, metalness: 0.7, roughness: 0.55 });
    const plateMat = material({ color: 0x26262e, metalness: 0.6, roughness: 0.66 });
    const spikeMat = material({ color: 0xb9bec7, metalness: 0.9, roughness: 0.3 });
    const lampMat = material({
      color: 0xfff2c4,
      emissive: 0xffe9a8,
      emissiveIntensity: 0.9,
      roughness: 0.3,
    });
    const accentMat = material({
      color: options.accent || '#F6DF9B',
      metalness: 0.5,
      roughness: 0.4,
    });

    // Rambarde avant et quatre pointes d’éperon.
    group.add(box(1.5, 0.14, 0.16, armorMat, 0, 0.3, 1.98));
    group.add(box(1.3, 0.1, 0.12, plateMat, 0, 0.52, 1.94));
    for (const x of [-0.55, -0.19, 0.19, 0.55]) {
      const spike = new THREE.Mesh(new THREE.ConeGeometry(0.07, 0.42, 7), spikeMat);
      spike.rotation.x = Math.PI / 2;
      spike.position.set(x, 0.3, 2.26);
      group.add(spike);
    }

    // Plaques latérales le long du monocoque.
    for (const side of [-1, 1]) {
      group.add(box(0.07, 0.32, 1.7, armorMat, side * 0.56, 0.4, -0.15));
      group.add(box(0.05, 0.1, 0.5, accentMat, side * 0.58, 0.54, -0.6));
      group.add(box(0.06, 0.26, 0.5, plateMat, side * 0.48, 0.4, 0.74));
    }

    // Cage de cockpit au-dessus du halo.
    group.add(box(0.46, 0.06, 0.62, armorMat, 0, 0.82, 0.14));
    for (const side of [-1, 1]) {
      group.add(box(0.05, 0.26, 0.05, armorMat, side * 0.2, 0.7, 0.44));
      group.add(box(0.05, 0.26, 0.05, armorMat, side * 0.2, 0.7, -0.16));
    }

    // Barre de phares et épines arrière.
    group.add(box(0.56, 0.09, 0.1, lampMat, 0, 0.5, 1.6));
    for (const x of [-0.4, 0, 0.4]) {
      const thorn = new THREE.Mesh(new THREE.ConeGeometry(0.06, 0.34, 6), spikeMat);
      thorn.rotation.x = -Math.PI / 2;
      thorn.position.set(x, 0.52, -1.64);
      group.add(thorn);
    }
  }

  function createVehicle(entry) {
    const options = {
      color: entry.color,
      accent: entry.accent,
      number: entry.number ?? entry.slot ?? 7,
      name: entry.name || 'WINNERLIFE',
    };
    if (entry.type === 'moto') return createMoto(options);
    const group = createF1(options);
    if (entry.armored) addArmor(group, options);
    return group;
  }

  window.WLRacingModels = { createVehicle, createF1, createMoto, labelTexture };
})();
