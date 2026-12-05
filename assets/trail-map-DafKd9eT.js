import{d as Pe,e as ce,f as Oe,g as Re,h as de,I as Ne,F as Ee,i as ge,j as ee,k as He,B as ue,l as je,V as O,M as xe,n as ne,L as Ge,o as Ve,q as qe,r as Me,s as We,C as Xe,t as Ye,v as Je,w as Ze,x as $e,T as Ke,y as Qe,R as et,z as Ae}from"./index-Bh5rKLYB.js";const tt=`<div class="rv-trail-layout">
  <div class="rv-trail-stage" aria-label="可旋转的三维轨迹预览"><canvas class="rv-trail-overlay" aria-hidden="true"></canvas></div>
  <aside class="rv-trail-settings">
    <fieldset><legend>视角</legend>
      <div><button class="rv-trail-sync">对齐回放视角</button> <button class="rv-trail-fit">俯视整局</button></div>
      <label>投影 <select class="rv-trail-projection"><option value="orthographic">正交</option><option value="perspective">透视</option></select></label>
      <label>景深 <input class="rv-trail-blur" type="range" min="0" max="100" value="0"><output></output></label>
      <div><select class="rv-trail-drag" aria-label="拖动方式"><option value="orbit">拖动旋转</option><option value="pan">拖动平移</option></select>
        <button class="rv-trail-minus" aria-label="缩小">−</button> <button class="rv-trail-plus" aria-label="放大">＋</button></div>
    </fieldset>
    <fieldset><legend>单位路线</legend>
      <label>配色 <select class="rv-trail-colors"><option value="player">按玩家</option><option value="team">按阵营</option></select></label>
      <label>透明度 <input class="rv-trail-opacity" type="range" min="0" max="100" value="20"><output></output></label>
    </fieldset>
    <fieldset><legend>弹药</legend>
      <label><input class="rv-trail-ammo" type="checkbox" checked> 显示弹药轨迹</label>
      <label>透明度 <input class="rv-trail-light" type="range" min="0" max="100" value="5"><output></output></label>
    </fieldset>
    <fieldset><legend>目标区</legend>
      <label><input class="rv-trail-box" type="checkbox" checked> 点位框</label>
      <label><input class="rv-trail-name" type="checkbox" checked> 点位名</label>
    </fieldset>
    <p class="rv-trail-status" role="status"></p>
  </aside>
</div>
`;de.line={worldUnits:{value:1},linewidth:{value:1},resolution:{value:new Re},dashOffset:{value:0},dashScale:{value:1},dashSize:{value:1},gapSize:{value:1}};ce.line={uniforms:Oe.merge([de.common,de.fog,de.line]),vertexShader:`
		#include <common>
		#include <color_pars_vertex>
		#include <fog_pars_vertex>
		#include <logdepthbuf_pars_vertex>
		#include <clipping_planes_pars_vertex>

		uniform float linewidth;
		uniform vec2 resolution;

		attribute vec3 instanceStart;
		attribute vec3 instanceEnd;

		attribute vec3 instanceColorStart;
		attribute vec3 instanceColorEnd;

		#ifdef WORLD_UNITS

			varying vec4 worldPos;
			varying vec3 worldStart;
			varying vec3 worldEnd;

			#ifdef USE_DASH

				varying vec2 vUv;

			#endif

		#else

			varying vec2 vUv;

		#endif

		#ifdef USE_DASH

			uniform float dashScale;
			attribute float instanceDistanceStart;
			attribute float instanceDistanceEnd;
			varying float vLineDistance;

		#endif

		float trimSegmentAlpha( const in vec4 start, const in vec4 end ) {

			// compute the interpolation factor needed to trim the segment so it terminates
			// between the camera plane and the near plane

			// conservative estimate of the near plane
			float a = projectionMatrix[ 2 ][ 2 ]; // 3nd entry in 3th column
			float b = projectionMatrix[ 3 ][ 2 ]; // 3nd entry in 4th column

			// we need different nearEstimate formula for reversed and default depth buffer
			// a is positive with a reversed depth buffer so it can be used for controlling the code flow
			float nearEstimate = ( a > 0.0 ) ? ( - b / ( a + 1.0 ) ) : ( - 0.5 * b / a );

			return ( nearEstimate - start.z ) / ( end.z - start.z );

		}

		void main() {

			#ifdef USE_COLOR

				vColor.xyz = ( position.y < 0.5 ) ? instanceColorStart : instanceColorEnd;

			#endif

			float aspect = resolution.x / resolution.y;

			// camera space
			vec4 start = modelViewMatrix * vec4( instanceStart, 1.0 );
			vec4 end = modelViewMatrix * vec4( instanceEnd, 1.0 );

			#ifdef USE_DASH

				float lineDistanceStart = dashScale * instanceDistanceStart;
				float lineDistanceEnd = dashScale * instanceDistanceEnd;

			#endif

			#ifdef WORLD_UNITS

				worldStart = start.xyz;
				worldEnd = end.xyz;

			#else

				vUv = uv;

			#endif

			// special case for perspective projection, and segments that terminate either in, or behind, the camera plane
			// clearly the gpu firmware has a way of addressing this issue when projecting into ndc space
			// but we need to perform ndc-space calculations in the shader, so we must address this issue directly
			// perhaps there is a more elegant solution -- WestLangley

			bool perspective = ( projectionMatrix[ 2 ][ 3 ] == - 1.0 ); // 4th entry in the 3rd column

			if ( perspective ) {

				if ( start.z < 0.0 && end.z >= 0.0 ) {

					float alpha = trimSegmentAlpha( start, end );
					end.xyz = mix( start.xyz, end.xyz, alpha );

					#ifdef USE_DASH

						lineDistanceEnd = mix( lineDistanceStart, lineDistanceEnd, alpha );

					#endif

				} else if ( end.z < 0.0 && start.z >= 0.0 ) {

					float alpha = trimSegmentAlpha( end, start );
					start.xyz = mix( end.xyz, start.xyz, alpha );

					#ifdef USE_DASH

						lineDistanceStart = mix( lineDistanceEnd, lineDistanceStart, alpha );

					#endif

				}

			}

			#ifdef USE_DASH

				vLineDistance = ( position.y < 0.5 ) ? lineDistanceStart : lineDistanceEnd;
				vUv = uv;

			#endif

			// clip space
			vec4 clipStart = projectionMatrix * start;
			vec4 clipEnd = projectionMatrix * end;

			// ndc space
			vec3 ndcStart = clipStart.xyz / clipStart.w;
			vec3 ndcEnd = clipEnd.xyz / clipEnd.w;

			// direction
			vec2 dir = ndcEnd.xy - ndcStart.xy;

			// account for clip-space aspect ratio
			dir.x *= aspect;
			dir = normalize( dir );

			#ifdef WORLD_UNITS

				vec3 worldDir = normalize( end.xyz - start.xyz );
				vec3 tmpFwd = perspective ? normalize( mix( start.xyz, end.xyz, 0.5 ) ) : vec3( 0.0, 0.0, - 1.0 );
				vec3 worldUp = normalize( cross( worldDir, tmpFwd ) );
				vec3 worldFwd = cross( worldDir, worldUp );
				worldPos = position.y < 0.5 ? start: end;

				// height offset
				float hw = linewidth * 0.5;
				worldPos.xyz += position.x < 0.0 ? hw * worldUp : - hw * worldUp;

				// don't extend the line if we're rendering dashes because we
				// won't be rendering the endcaps
				#ifndef USE_DASH

					// cap extension
					worldPos.xyz += position.y < 0.5 ? - hw * worldDir : hw * worldDir;

					// add width to the box
					worldPos.xyz += worldFwd * hw;

					// endcaps
					if ( position.y > 1.0 || position.y < 0.0 ) {

						worldPos.xyz -= worldFwd * 2.0 * hw;

					}

				#endif

				// project the worldpos
				vec4 clip = projectionMatrix * worldPos;

				// shift the depth of the projected points so the line
				// segments overlap neatly
				vec3 clipPose = ( position.y < 0.5 ) ? ndcStart : ndcEnd;

				// only shift the depth of vertices in front of the camera (#35137)
				if ( clip.w > 0.0 ) clip.z = clipPose.z * clip.w;

			#else

				vec2 offset = vec2( dir.y, - dir.x );
				// undo aspect ratio adjustment
				dir.x /= aspect;
				offset.x /= aspect;

				// sign flip
				if ( position.x < 0.0 ) offset *= - 1.0;

				// endcaps
				if ( position.y < 0.0 ) {

					offset += - dir;

				} else if ( position.y > 1.0 ) {

					offset += dir;

				}

				// adjust for linewidth
				offset *= linewidth;

				// adjust for clip-space to screen-space conversion // maybe resolution should be based on viewport ...
				offset /= resolution.y;

				// select end
				vec4 clip = ( position.y < 0.5 ) ? clipStart : clipEnd;

				// back to clip space
				offset *= clip.w;

				clip.xy += offset;

			#endif

			gl_Position = clip;

			vec4 mvPosition = ( position.y < 0.5 ) ? start : end; // this is an approximation

			#include <logdepthbuf_vertex>
			#include <clipping_planes_vertex>
			#include <fog_vertex>

		}
		`,fragmentShader:`
		uniform vec3 diffuse;
		uniform float opacity;
		uniform float linewidth;

		#ifdef USE_DASH

			uniform float dashOffset;
			uniform float dashSize;
			uniform float gapSize;

		#endif

		varying float vLineDistance;

		#ifdef WORLD_UNITS

			varying vec4 worldPos;
			varying vec3 worldStart;
			varying vec3 worldEnd;

			#ifdef USE_DASH

				varying vec2 vUv;

			#endif

		#else

			varying vec2 vUv;

		#endif

		#include <common>
		#include <color_pars_fragment>
		#include <fog_pars_fragment>
		#include <logdepthbuf_pars_fragment>
		#include <clipping_planes_pars_fragment>

		vec2 closestLineToLine(vec3 p1, vec3 p2, vec3 p3, vec3 p4) {

			float mua;
			float mub;

			vec3 p13 = p1 - p3;
			vec3 p43 = p4 - p3;

			vec3 p21 = p2 - p1;

			float d1343 = dot( p13, p43 );
			float d4321 = dot( p43, p21 );
			float d1321 = dot( p13, p21 );
			float d4343 = dot( p43, p43 );
			float d2121 = dot( p21, p21 );

			float denom = d2121 * d4343 - d4321 * d4321;

			float numer = d1343 * d4321 - d1321 * d4343;

			mua = numer / denom;
			mua = clamp( mua, 0.0, 1.0 );
			mub = ( d1343 + d4321 * ( mua ) ) / d4343;
			mub = clamp( mub, 0.0, 1.0 );

			return vec2( mua, mub );

		}

		void main() {

			float alpha = opacity;
			vec4 diffuseColor = vec4( diffuse, alpha );

			#include <clipping_planes_fragment>

			#ifdef USE_DASH

				if ( vUv.y < - 1.0 || vUv.y > 1.0 ) discard; // discard endcaps

				if ( mod( vLineDistance + dashOffset, dashSize + gapSize ) > dashSize ) discard; // todo - FIX

			#endif

			#ifdef WORLD_UNITS

				float len;

				if ( isOrthographic ) {

					// View rays are parallel to the z axis so the distance reduces to camera-space XY
					vec2 lineDir = worldEnd.xy - worldStart.xy;
					float t = clamp( dot( worldPos.xy - worldStart.xy, lineDir ) / dot( lineDir, lineDir ), 0.0, 1.0 );
					len = length( worldStart.xy + lineDir * t - worldPos.xy );

				} else {

					// Find the closest points on the view ray and the line segment
					vec3 rayEnd = normalize( worldPos.xyz ) * 1e5;
					vec3 lineDir = worldEnd - worldStart;
					vec2 params = closestLineToLine( worldStart, worldEnd, vec3( 0.0, 0.0, 0.0 ), rayEnd );

					vec3 p1 = worldStart + lineDir * params.x;
					vec3 p2 = rayEnd * params.y;
					vec3 delta = p1 - p2;
					len = length( delta );

				}

				float norm = len / linewidth;

				#ifndef USE_DASH

					#ifdef USE_ALPHA_TO_COVERAGE

						float dnorm = fwidth( norm );
						alpha = 1.0 - smoothstep( 0.5 - dnorm, 0.5 + dnorm, norm );

					#else

						if ( norm > 0.5 ) {

							discard;

						}

					#endif

				#endif

			#else

				#ifdef USE_ALPHA_TO_COVERAGE

					// artifacts appear on some hardware if a derivative is taken within a conditional
					float a = vUv.x;
					float b = ( vUv.y > 0.0 ) ? vUv.y - 1.0 : vUv.y + 1.0;
					float len2 = a * a + b * b;
					float dlen = fwidth( len2 );

					if ( abs( vUv.y ) > 1.0 ) {

						alpha = 1.0 - smoothstep( 1.0 - dlen, 1.0 + dlen, len2 );

					}

				#else

					if ( abs( vUv.y ) > 1.0 ) {

						float a = vUv.x;
						float b = ( vUv.y > 0.0 ) ? vUv.y - 1.0 : vUv.y + 1.0;
						float len2 = a * a + b * b;

						if ( len2 > 1.0 ) discard;

					}

				#endif

			#endif

			#include <logdepthbuf_fragment>
			#include <color_fragment>

			gl_FragColor = vec4( diffuseColor.rgb, alpha );

			#include <tonemapping_fragment>
			#include <colorspace_fragment>
			#include <fog_fragment>
			#include <premultiplied_alpha_fragment>

		}
		`};class ke extends Pe{constructor(e){super({type:"LineMaterial",uniforms:Oe.clone(ce.line.uniforms),vertexShader:ce.line.vertexShader,fragmentShader:ce.line.fragmentShader,clipping:!0}),this.isLineMaterial=!0,this.setValues(e)}get color(){return this.uniforms.diffuse.value}set color(e){this.uniforms.diffuse.value=e}get worldUnits(){return"WORLD_UNITS"in this.defines}set worldUnits(e){e===!0!==this.worldUnits&&(this.needsUpdate=!0),e===!0?this.defines.WORLD_UNITS="":delete this.defines.WORLD_UNITS}get linewidth(){return this.uniforms.linewidth.value}set linewidth(e){this.uniforms.linewidth&&(this.uniforms.linewidth.value=e)}get dashed(){return"USE_DASH"in this.defines}set dashed(e){e===!0!==this.dashed&&(this.needsUpdate=!0),e===!0?this.defines.USE_DASH="":delete this.defines.USE_DASH}get dashScale(){return this.uniforms.dashScale.value}set dashScale(e){this.uniforms.dashScale.value=e}get dashSize(){return this.uniforms.dashSize.value}set dashSize(e){this.uniforms.dashSize.value=e}get dashOffset(){return this.uniforms.dashOffset.value}set dashOffset(e){this.uniforms.dashOffset.value=e}get gapSize(){return this.uniforms.gapSize.value}set gapSize(e){this.uniforms.gapSize.value=e}get opacity(){return this.uniforms.opacity.value}set opacity(e){this.uniforms&&(this.uniforms.opacity.value=e)}get resolution(){return this.uniforms.resolution.value}set resolution(e){this.uniforms.resolution.value.copy(e)}get alphaToCoverage(){return"USE_ALPHA_TO_COVERAGE"in this.defines}set alphaToCoverage(e){this.defines&&(e===!0!==this.alphaToCoverage&&(this.needsUpdate=!0),e===!0?this.defines.USE_ALPHA_TO_COVERAGE="":delete this.defines.USE_ALPHA_TO_COVERAGE)}}const Ue=new ue,oe=new O;class Ie extends Ne{constructor(){super(),this.isLineSegmentsGeometry=!0,this.type="LineSegmentsGeometry";const e=[-1,2,0,1,2,0,-1,1,0,1,1,0,-1,0,0,1,0,0,-1,-1,0,1,-1,0],n=[-1,2,1,2,-1,1,1,1,-1,-1,1,-1,-1,-2,1,-2],a=[0,2,1,2,3,1,2,4,3,4,5,3,4,6,5,6,7,5];this.setIndex(a),this.setAttribute("position",new Ee(e,3)),this.setAttribute("uv",new Ee(n,2))}applyMatrix4(e){const n=this.attributes.instanceStart,a=this.attributes.instanceEnd;return n!==void 0&&(n.applyMatrix4(e),a.applyMatrix4(e),n.needsUpdate=!0),this.boundingBox!==null&&this.computeBoundingBox(),this.boundingSphere!==null&&this.computeBoundingSphere(),this}setPositions(e){let n;e instanceof Float32Array?n=e:Array.isArray(e)&&(n=new Float32Array(e));const a=new ge(n,6,1);return this.setAttribute("instanceStart",new ee(a,3,0)),this.setAttribute("instanceEnd",new ee(a,3,3)),this.instanceCount=this.attributes.instanceStart.count,this.computeBoundingBox(),this.computeBoundingSphere(),this}setColors(e){let n;e instanceof Float32Array?n=e:Array.isArray(e)&&(n=new Float32Array(e));const a=new ge(n,6,1);return this.setAttribute("instanceColorStart",new ee(a,3,0)),this.setAttribute("instanceColorEnd",new ee(a,3,3)),this}fromWireframeGeometry(e){return this.setPositions(e.attributes.position.array),this}fromEdgesGeometry(e){return this.setPositions(e.attributes.position.array),this}fromMesh(e){return this.fromWireframeGeometry(new He(e.geometry)),this}fromLineSegments(e){const n=e.geometry;return this.setPositions(n.attributes.position.array),this}computeBoundingBox(){this.boundingBox===null&&(this.boundingBox=new ue);const e=this.attributes.instanceStart,n=this.attributes.instanceEnd;e!==void 0&&n!==void 0&&(this.boundingBox.setFromBufferAttribute(e),Ue.setFromBufferAttribute(n),this.boundingBox.union(Ue))}computeBoundingSphere(){this.boundingSphere===null&&(this.boundingSphere=new je),this.boundingBox===null&&this.computeBoundingBox();const e=this.attributes.instanceStart,n=this.attributes.instanceEnd;if(e!==void 0&&n!==void 0){const a=this.boundingSphere.center;this.boundingBox.getCenter(a);let c=0;for(let l=0,u=e.count;l<u;l++)oe.fromBufferAttribute(e,l),c=Math.max(c,a.distanceToSquared(oe)),oe.fromBufferAttribute(n,l),c=Math.max(c,a.distanceToSquared(oe));this.boundingSphere.radius=Math.sqrt(c),isNaN(this.boundingSphere.radius)&&console.error("THREE.LineSegmentsGeometry.computeBoundingSphere(): Computed radius is NaN. The instanced position data is likely to have NaN values.",this)}}toJSON(){}}const he=new ne,De=new O,Ce=new O,z=new ne,E=new ne,k=new ne,me=new O,ve=new Ve,M=new Ge,Te=new O,re=new ue,le=new je,I=new ne;let F,$;function Be(d,e,n){return I.set(0,0,-e,1).applyMatrix4(d.projectionMatrix),I.multiplyScalar(1/I.w),I.x=$/n.width,I.y=$/n.height,I.applyMatrix4(d.projectionMatrixInverse),I.multiplyScalar(1/I.w),Math.abs(Math.max(I.x,I.y))}function nt(d,e){const n=d.matrixWorld,a=d.geometry,c=a.attributes.instanceStart,l=a.attributes.instanceEnd,u=Math.min(a.instanceCount,c.count);for(let s=0,f=u;s<f;s++){M.start.fromBufferAttribute(c,s),M.end.fromBufferAttribute(l,s),M.applyMatrix4(n);const g=new O,S=new O;F.distanceSqToSegment(M.start,M.end,S,g),S.distanceTo(g)<$*.5&&e.push({point:S,pointOnLine:g,distance:F.origin.distanceTo(S),object:d,face:null,faceIndex:s,uv:null,uv1:null})}}function it(d,e,n){const a=e.projectionMatrix,l=d.material.resolution,u=d.matrixWorld,s=d.geometry,f=s.attributes.instanceStart,g=s.attributes.instanceEnd,S=Math.min(s.instanceCount,f.count),h=-e.near;F.at(1,k),k.w=1,k.applyMatrix4(e.matrixWorldInverse),k.applyMatrix4(a),k.multiplyScalar(1/k.w),k.x*=l.x/2,k.y*=l.y/2,k.z=0,me.copy(k),ve.multiplyMatrices(e.matrixWorldInverse,u);for(let y=0,D=S;y<D;y++){if(z.fromBufferAttribute(f,y),E.fromBufferAttribute(g,y),z.w=1,E.w=1,z.applyMatrix4(ve),E.applyMatrix4(ve),z.z>h&&E.z>h)continue;if(z.z>h){const _=z.z-E.z,C=(z.z-h)/_;z.lerp(E,C)}else if(E.z>h){const _=E.z-z.z,C=(E.z-h)/_;E.lerp(z,C)}z.applyMatrix4(a),E.applyMatrix4(a),z.multiplyScalar(1/z.w),E.multiplyScalar(1/E.w),z.x*=l.x/2,z.y*=l.y/2,E.x*=l.x/2,E.y*=l.y/2,M.start.copy(z),M.start.z=0,M.end.copy(E),M.end.z=0;const R=M.closestPointToPointParameter(me,!0);M.at(R,Te);const N=qe.lerp(z.z,E.z,R),V=N>=-1&&N<=1,P=me.distanceTo(Te)<$*.5;if(V&&P){M.start.fromBufferAttribute(f,y),M.end.fromBufferAttribute(g,y),M.start.applyMatrix4(u),M.end.applyMatrix4(u);const _=new O,C=new O;F.distanceSqToSegment(M.start,M.end,C,_),n.push({point:C,pointOnLine:_,distance:F.origin.distanceTo(C),object:d,face:null,faceIndex:y,uv:null,uv1:null})}}}class at extends xe{constructor(e=new Ie,n=new ke({color:Math.random()*16777215})){super(e,n),this.isLineSegments2=!0,this.type="LineSegments2"}computeLineDistances(){const e=this.geometry,n=e.attributes.instanceStart,a=e.attributes.instanceEnd,c=new Float32Array(2*n.count);for(let u=0,s=0,f=n.count;u<f;u++,s+=2)De.fromBufferAttribute(n,u),Ce.fromBufferAttribute(a,u),c[s]=s===0?0:c[s-1],c[s+1]=c[s]+De.distanceTo(Ce);const l=new ge(c,2,1);return e.setAttribute("instanceDistanceStart",new ee(l,1,0)),e.setAttribute("instanceDistanceEnd",new ee(l,1,1)),this}raycast(e,n){const a=this.material.worldUnits,c=e.camera;if(c===null&&!a&&console.error('LineSegments2: "Raycaster.camera" needs to be set in order to raycast against LineSegments2 while worldUnits is set to false.'),a===!1&&(this.material.resolution.x===0||this.material.resolution.y===0))return;const l=e.params.Line2!==void 0&&e.params.Line2.threshold||0;F=e.ray;const u=this.matrixWorld,s=this.geometry,f=this.material;$=f.linewidth+l,s.boundingSphere===null&&s.computeBoundingSphere(),le.copy(s.boundingSphere).applyMatrix4(u);let g;if(a)g=$*.5;else{const h=Math.max(c.near,le.distanceToPoint(F.origin));g=Be(c,h,f.resolution)}if(le.radius+=g,F.intersectsSphere(le)===!1)return;s.boundingBox===null&&s.computeBoundingBox(),re.copy(s.boundingBox).applyMatrix4(u);let S;if(a)S=$*.5;else{const h=Math.max(c.near,re.distanceToPoint(F.origin));S=Be(c,h,f.resolution)}re.expandByScalar(S),F.intersectsBox(re)!==!1&&(a?nt(this,n):it(this,c,n))}onBeforeRender(e){const n=this.material.uniforms;n&&n.resolution&&(e.getViewport(he),this.material.uniforms.resolution.value.set(he.z,he.w))}}function st(d,e){const n=d.renderer,a=[new Me,new Me],c=new Pe({uniforms:{alphaTeam:{value:a[0].texture},bravoTeam:{value:a[1].texture}},transparent:!0,depthTest:!1,depthWrite:!1,vertexShader:`
      varying vec2 screenUv;
      void main() { screenUv = uv; gl_Position = vec4(position.xy, 0., 1.); }
    `,fragmentShader:`
      uniform sampler2D alphaTeam, bravoTeam;
      varying vec2 screenUv;
      void main() {
        vec4 a = texture2D(alphaTeam, screenUv), b = texture2D(bravoTeam, screenUv);
        float coverage = a.a + b.a;
        if (coverage == 0.) discard;
        // 目标纹理中的 RGB 已乘覆盖率。平方根保留稀疏一侧穿过密集路线的颜色。
        float wa = sqrt(a.a), wb = sqrt(b.a);
        vec3 color = (a.rgb / max(wa, 0.001) + b.rgb / max(wb, 0.001)) / (wa + wb);
        gl_FragColor = vec4(color, coverage - a.a * b.a);
        #include <colorspace_fragment>
      }
    `}),l=new xe(new We(2,2),c);l.frustumCulled=!1,l.renderOrder=2,d.scene.add(l);const u=new Re,s=new Xe;return{render(){const f=d.camera,g=f.layers.mask,S=n.getRenderTarget(),h=n.getClearAlpha();n.getClearColor(s),n.getDrawingBufferSize(u);try{n.setClearColor(0,0),e.colorWrite=!1,a.forEach((y,D)=>{y.setSize(u.x,u.y),f.layers.set(D+1),n.setRenderTarget(y),n.render(d.scene,f)})}finally{e.colorWrite=!0,f.layers.mask=g,n.setRenderTarget(S),n.setClearColor(s,h)}},dispose(){l.removeFromParent(),l.geometry.dispose(),c.dispose();for(const f of a)f.dispose()}}}const ye="#d8c28f";function ot(d,e,n){const{bounds:a,height:c,minimap:l}=n,u=new ue,s=new O,f=[];function g(i,r,b){const o=new Ie;o.setPositions(i);const p=new ke({color:r,linewidth:b===1?.8:1.45,transparent:!0,depthWrite:!1});(b===1||b===2)&&(p.linewidth*=3,p.fragmentShader=p.fragmentShader.replace("#include <color_fragment>",`
        #include <color_fragment>
        float radius = length(vec2(vUv.x, max(abs(vUv.y) - 1.0, 0.0)));
        float core = 1.0 - smoothstep(0.22, 0.42, radius);
        float halo = 0.22 * (1.0 - smoothstep(0.28, 1.0, radius));
        alpha *= mix(halo, 1.0, core);
      `));const w=new at(o,p);return w.renderOrder=b,d.scene.add(w),f.push(w),w}const S=a.xmax-a.xmin,h=a.zmax-a.zmin,y=new We(S,h,128,128).rotateX(-Math.PI/2).translate(a.xmin+S/2,0,a.zmin+h/2),D=y.attributes.position;for(let i=0;i<D.count;i++)D.setY(i,c(D.getX(i),D.getZ(i)));const A=new Ye({color:l?"#849197":"#29353c",polygonOffset:!0,polygonOffsetFactor:1,polygonOffsetUnits:2}),R=new xe(y,A);R.layers.enable(1),R.layers.enable(2),d.scene.add(R),u.expandByPoint(s.set(a.xmin,0,a.zmin)),u.expandByPoint(s.set(a.xmax,0,a.zmax));let N=!1;async function V(i){let r;try{r=await new Ke().loadAsync(i)}catch{return!1}return N?(r.dispose(),!1):(r.colorSpace=Qe,A.map=r,A.needsUpdate=!0,d.invalidate(),!0)}const P=new Map;function _(i,r,b,o){const p=new Set(o?.breaks.map(Math.fround)),w=Math.min(b,e.duration),U=x=>{const T=r[x+1],G=r[x+3];return s.set(T,o&&!o.air?c(T,G)+2:r[x+2],G)};for(let x=4;x<r.length&&r[x-4]<w;x+=4){if(p.has(r[x])||o?.carried.some(([W,Y])=>r[x-4]<Y&&r[x]>W))continue;const T=U(x-4),G=T.x,t=T.y,m=T.z,v=U(x);G===v.x&&t===v.y&&m===v.z||(r[x]>w&&v.lerp({x:G,y:t,z:m},(r[x]-w)/(r[x]-r[x-4])),i.push(G,t,m,v.x,v.y,v.z),u.expandByPoint(v),u.expandByPoint(s.set(G,t,m)))}}for(const i of e.units){let r=P.get(i.player);r||(r=[],P.set(i.player,r)),_(r,i.track,Math.min(i.end??1/0,i.death??1/0),i)}const C=[...P].map(([i,r])=>({player:i,object:g(r,"#adbcc6",2)})),te=new Map(e.players.map(i=>[i.id,i.team]));for(const{player:i,object:r}of C)r.layers.set(te.get(i)==="bravo"?2:1);const q=st(d,A),K=[];for(const i of e.missiles)_(K,i.track,i.end);const j=g(K,ye,1),Q=[];for(const i of e.shots){const r=Je(e,i,(U,x,T)=>Ze(U.track,x,T)?(U.air||(T.y=c(T.x,T.z)),!0):!1,c);if(!r)continue;let{x:b,y:o,z:p}=r.from;const w=r.apex||r.drop?20:1;for(let U=1;U<=w;U++)$e(r,U/w,s),Q.push(b,o,p,s.x,s.y,s.z),u.expandByPoint(s),{x:b,y:o,z:p}=s}const H=g(Q,ye,1),X=[],ie=e.zones.filter(i=>i.outline.length>=3).map(i=>{const r=new O;return i.outline.forEach(([b,o],p)=>{const[w,U]=i.outline[(p+1)%i.outline.length];X.push(b,c(b,o)+4,o,w,c(w,U)+4,U),r.add(s.set(b,c(b,o)+6,o))}),{name:i.name,center:r.divideScalar(i.outline.length)}}),ae=g(X,"#dce3e5",3);return ae.material.opacity=.8,{extent:u,units:C,missiles:j,fire:H,zones:ae,labels:ie,composite:q,minimapReady:l?V(l):Promise.resolve(!1),dispose(){N=!0,q.dispose();for(const i of f)i.geometry.dispose(),i.material.dispose();y.dispose(),A.map?.dispose(),A.dispose()}}}const Le=new WeakMap;function lt(d,e,n,a,c){const l=d.scene,u=d.surfaceSnapshot();if(!l||!u)throw new Error("请先载入对局。");n.innerHTML=tt;const s=i=>n.querySelector(".rv-trail-"+i),f=i=>s(i),g=i=>s(i),S=s("stage"),h=s("overlay"),y=s("status"),D=s("settings"),A=document.createElement("button");A.type="button",A.className="rv-trail-settings-toggle",n.append(A);const R=g("projection"),N=f("blur"),V=f("opacity"),P=f("ammo"),_=f("light"),C=f("box"),te=f("name"),q=g("colors"),K=g("drag"),j=Le.get(d);j&&(V.value=j.opacity,P.checked=j.ammo,_.value=j.light,C.checked=j.boxes,te.checked=j.names,q.value=j.mode,K.value=j.drag);const Q=new AbortController,H=(i,r,b)=>i.addEventListener(r,b,{signal:Q.signal});D.hidden=!1,A.textContent="收起设置",A.setAttribute("aria-expanded","true"),y.textContent="正在生成轨迹…",a.disabled=!0;let X=()=>{},ie=()=>{};function ae(){Le.set(d,{opacity:V.value,ammo:P.checked,light:_.value,boxes:C.checked,names:te.checked,mode:q.value,drag:K.value}),Q.abort(),X(),n.replaceChildren()}try{let i=function(){o.setProjection(R.value),o.setDepthOfField(N.valueAsNumber/100),_.disabled=!P.checked;for(const t of[N,V,_])t.parentElement.querySelector("output").value=t.value+"%";for(const{player:t,object:m}of p.units){const v=T.get(t)?.team;m.material.color.set((q.value==="team"&&v?w.teams[v]:U.get(t)?.color)??e.players.neutral),m.material.opacity=V.valueAsNumber/100,m.visible=m.material.opacity>0}for(const[t,m]of[[p.missiles,.8],[p.fire,.45]])t.material.opacity=_.valueAsNumber/100*m,t.visible=P.checked&&t.material.opacity>0;p.zones.visible=C.checked,o.invalidate()},r=function(){const t=d.stage.viewSnapshot();o.focus.copy(t.focus),o.yaw=t.yaw,o.tilt=t.tilt,o.span=t.span,R.value=t.projection,N.value=String(Math.round(t.blur*100)),i()},b=function(t){const m=o.width,v=o.height;if(t.save(),t.scale(t.canvas.width/m,t.canvas.height/v),t.font="600 13px system-ui",te.checked)for(const B of p.labels){const L=o.toScreen(B.center);L&&(t.textAlign="center",t.lineWidth=3,t.strokeStyle="#102027",t.fillStyle="#f2f5f4",t.strokeText(B.name,L.x,L.y),t.fillText(B.name,L.x,L.y))}t.textAlign="left";const W=q.value==="team"?1:Math.max(1,Math.min(5,Math.floor((m-86)/108))),Y=Math.min(138,(m-86)/W),J=["alpha","bravo"].map(B=>{const L=q.value==="team"?[{name:"单位路线",color:w.teams[B]}]:x.filter(Z=>Z.team===B).map(Z=>({name:Z.name||String(Z.id),color:U.get(Z.id)?.color??e.players.neutral}));return{team:B,entries:L,count:Math.max(1,Math.ceil(L.length/W))}}),we=34+J.reduce((B,L)=>B+L.count*18,0),se=v-we-8,Fe=Math.min(W,Math.max(1,...J.map(B=>B.entries.length))),fe=Math.min(m-16,Math.max(250,70+Fe*Y));t.fillStyle="rgba(10,19,25,.83)",t.fillRect(8,se,fe,we),t.fillStyle="#edf3f4",t.fillText(G,18,se+19,fe-110),P.checked&&_.valueAsNumber>0&&(t.fillStyle=ye,t.textAlign="right",t.fillText("弹药 "+_.value+"%",fe-3,se+19),t.textAlign="left");let pe=se+39;t.font="12px system-ui";for(const{team:B,entries:L,count:Z}of J)t.fillStyle="#c0cbd1",t.fillText(B==="alpha"?"Alpha":"Bravo",18,pe),L.forEach((be,Se)=>{const _e=62+Se%W*Y,ze=pe+Math.floor(Se/W)*18;t.fillStyle=be.color,t.fillRect(_e,ze-5,10,3),t.fillStyle="#e5edf0",t.fillText(be.name,_e+14,ze,Y-17)}),pe+=Z*18;t.restore()};const o=new et(S,e);X=()=>o.dispose(),o.attachControls({panOnDrag:()=>K.value==="pan"});const p=ot(o,l,u);o.onFrame=p.composite.render,X=()=>{p.dispose(),o.dispose()};let w=d.trailColors(),U=w.styles??Ae(e).stylesFor(l.players);ie=t=>{e=t,w=d.trailColors(),U=w.styles??Ae(e).stylesFor(l.players),o.setTheme(e),i()};const x=[...l.players].sort((t,m)=>t.id-m.id),T=new Map(x.map(t=>[t.id,t])),G=l.mapName||l.map||"未知地图";o.afterFrame=()=>{const t=o.renderer.domElement;(h.width!==t.width||h.height!==t.height)&&(h.width=t.width,h.height=t.height);const m=h.getContext("2d");m.clearRect(0,0,h.width,h.height),b(m)},H(D,"input",i),H(s("sync"),"click",r),H(s("fit"),"click",()=>{R.value="orthographic",o.yaw=0,o.tilt=Math.PI/2,i(),o.fit({xmin:p.extent.min.x,xmax:p.extent.max.x,zmin:p.extent.min.z,zmax:p.extent.max.z}),o.maxSpan=Math.max(o.span*2,o.maxSpan)}),H(s("plus"),"click",()=>o.zoomAt(.78)),H(s("minus"),"click",()=>o.zoomAt(1/.78)),H(A,"click",()=>{D.hidden=!D.hidden,A.textContent=D.hidden?"展开设置":"收起设置",A.setAttribute("aria-expanded",String(!D.hidden))}),H(a,"click",()=>{const t={width:o.width,height:o.height},m=1920/Math.max(t.width,t.height),v=document.createElement("canvas");v.width=Math.max(1,Math.round(t.width*m)),v.height=Math.max(1,Math.round(t.height*m));try{o.beginCapture(t,v),o.updateCamera(),p.composite.render(),o.renderScene();const W=v.getContext("2d");W.drawImage(o.renderer.domElement,0,0,v.width,v.height),b(W),v.toBlob(Y=>{if(!Y){y.textContent="PNG 生成失败，请重试。";return}const J=document.createElement("a");J.href=URL.createObjectURL(Y),J.download=c+"-"+l.match+"-trails.png",J.click(),setTimeout(()=>URL.revokeObjectURL(J.href),6e4)})}catch{y.textContent="PNG 生成失败，请重试。"}finally{o.endCapture()}}),r(),u.minimap&&(y.textContent="正在载入轨迹图底图…"),p.minimapReady.then(t=>{Q.signal.aborted||(y.textContent=t?"弹药层包含记录的导弹轨迹和推算的射弹轨迹。":"底图不可用，保存的 PNG 将使用当前地形。",a.disabled=!1)})}catch(i){X(),X=()=>{},y.textContent="无法生成轨迹图："+i.message}return{dispose:ae,refreshColors:ie}}export{lt as mountTrailMap};
