// MVM_Look.fx — «киношный» вид для мувиков CS2 (cs2-mvm-tool).
// Один проход: резкость, хроматическая аберрация, туман по глубине, цвет
// (lift/gain, контраст, насыщенность), виньетка, зерно.
// Туман по глубине работает, когда HLAE отдаёт буфер глубины (аддон ReShade_advancedfx,
// mirv_reshade enabled 1). Подписи на английском: стандартный шрифт ReShade без кириллицы.

#include "ReShade.fxh"

uniform float Sharpen <
	ui_type = "slider"; ui_min = 0.0; ui_max = 2.0; ui_step = 0.01;
	ui_category = "Detail"; ui_label = "Sharpen";
> = 0.30;

uniform float Aberration <
	ui_type = "slider"; ui_min = 0.0; ui_max = 6.0; ui_step = 0.01;
	ui_category = "Lens"; ui_label = "Chromatic aberration";
	ui_tooltip = "Radial RGB split, grows toward the frame edges";
> = 1.0;

uniform float VignetteStrength <
	ui_type = "slider"; ui_min = 0.0; ui_max = 1.0; ui_step = 0.01;
	ui_category = "Lens"; ui_label = "Vignette strength";
> = 0.35;

uniform float VignetteRadius <
	ui_type = "slider"; ui_min = 0.3; ui_max = 1.6; ui_step = 0.01;
	ui_category = "Lens"; ui_label = "Vignette radius";
> = 0.95;

uniform float VignetteSoftness <
	ui_type = "slider"; ui_min = 0.05; ui_max = 1.0; ui_step = 0.01;
	ui_category = "Lens"; ui_label = "Vignette softness";
> = 0.55;

uniform float FogAmount <
	ui_type = "slider"; ui_min = 0.0; ui_max = 1.0; ui_step = 0.01;
	ui_category = "Depth fog"; ui_label = "Fog amount";
	ui_tooltip = "Needs the depth buffer (ReShade_advancedfx). 0 = off";
> = 0.0;

uniform float FogStart <
	ui_type = "slider"; ui_min = 0.0; ui_max = 1.0; ui_step = 0.001;
	ui_category = "Depth fog"; ui_label = "Fog start (linear depth)";
> = 0.02;

uniform float FogEnd <
	ui_type = "slider"; ui_min = 0.0; ui_max = 1.0; ui_step = 0.001;
	ui_category = "Depth fog"; ui_label = "Fog end (linear depth)";
> = 0.25;

uniform float3 FogColor <
	ui_type = "color"; ui_category = "Depth fog"; ui_label = "Fog color";
> = float3(0.62, 0.68, 0.76);

uniform float3 Lift <
	ui_type = "color"; ui_category = "Color"; ui_label = "Lift (shadows tint)";
> = float3(0.0, 0.0, 0.0);

uniform float3 Gain <
	ui_type = "color"; ui_category = "Color"; ui_label = "Gain (highlights tint)";
> = float3(1.0, 1.0, 1.0);

uniform float Exposure <
	ui_type = "slider"; ui_min = -2.0; ui_max = 2.0; ui_step = 0.01;
	ui_category = "Color"; ui_label = "Exposure (stops)";
> = 0.0;

uniform float Contrast <
	ui_type = "slider"; ui_min = 0.5; ui_max = 1.6; ui_step = 0.01;
	ui_category = "Color"; ui_label = "Contrast";
> = 1.05;

uniform float Saturation <
	ui_type = "slider"; ui_min = 0.0; ui_max = 2.0; ui_step = 0.01;
	ui_category = "Color"; ui_label = "Saturation";
> = 1.10;

uniform float GrainAmount <
	ui_type = "slider"; ui_min = 0.0; ui_max = 0.25; ui_step = 0.001;
	ui_category = "Film"; ui_label = "Grain amount";
> = 0.035;

uniform float GrainSize <
	ui_type = "slider"; ui_min = 1.0; ui_max = 4.0; ui_step = 0.1;
	ui_category = "Film"; ui_label = "Grain size (px)";
> = 1.5;

uniform bool AnimateGrain <
	ui_category = "Film"; ui_label = "Animate grain";
	ui_tooltip = "Turn off for deterministic renders";
> = true;

uniform int FrameCount < source = "framecount"; >;

static const float3 LUMA = float3(0.2126, 0.7152, 0.0722);

float Hash12(float2 p)
{
	float3 p3 = frac(float3(p.xyx) * 0.1031);
	p3 += dot(p3, p3.yzx + 33.33);
	return frac((p3.x + p3.y) * p3.z);
}

float3 SampleCA(float2 uv, float2 dir)
{
	float3 c;
	c.r = tex2D(ReShade::BackBuffer, uv + dir).r;
	c.g = tex2D(ReShade::BackBuffer, uv).g;
	c.b = tex2D(ReShade::BackBuffer, uv - dir).b;
	return c;
}

float3 PS_MVMLook(float4 vpos : SV_Position, float2 uv : TEXCOORD) : SV_Target
{
	float2 centered = uv - 0.5;
	// Аберрация: сдвиг каналов по радиусу, сильнее к краям
	float2 caDir = centered * dot(centered, centered) * Aberration * 0.02;
	float3 color = SampleCA(uv, caDir);

	// Резкость: unsharp mask по 4 соседям
	if (Sharpen > 0.0)
	{
		float2 px = BUFFER_PIXEL_SIZE;
		float3 blur = tex2D(ReShade::BackBuffer, uv + float2(px.x, 0)).rgb
			+ tex2D(ReShade::BackBuffer, uv - float2(px.x, 0)).rgb
			+ tex2D(ReShade::BackBuffer, uv + float2(0, px.y)).rgb
			+ tex2D(ReShade::BackBuffer, uv - float2(0, px.y)).rgb;
		blur *= 0.25;
		float3 center = tex2D(ReShade::BackBuffer, uv).rgb;
		float detail = dot(center - blur, LUMA);
		color += clamp(detail * Sharpen, -0.08, 0.08);
	}

	// Туман по глубине
	if (FogAmount > 0.0)
	{
		float depth = ReShade::GetLinearizedDepth(uv);
		float fog = smoothstep(FogStart, max(FogEnd, FogStart + 0.0001), depth) * FogAmount;
		color = lerp(color, FogColor, fog);
	}

	// Цвет
	color *= exp2(Exposure);
	color = color * Gain + Lift * (1.0 - color);
	float luma = dot(color, LUMA);
	color = lerp(luma.xxx, color, Saturation);
	color = (color - 0.5) * Contrast + 0.5;
	color = saturate(color);

	// Виньетка (с учётом пропорций кадра)
	float2 v = centered * float2(BUFFER_ASPECT_RATIO, 1.0) / sqrt(BUFFER_ASPECT_RATIO * BUFFER_ASPECT_RATIO * 0.25 + 0.25);
	float dist = length(v);
	float vig = smoothstep(VignetteRadius, VignetteRadius - VignetteSoftness, dist);
	color *= lerp(1.0, vig, VignetteStrength);

	// Зерно: сильнее в средних тонах
	if (GrainAmount > 0.0)
	{
		float2 cell = floor(vpos.xy / GrainSize);
		float seed = AnimateGrain ? float(FrameCount % 1024) : 0.0;
		float n = Hash12(cell + seed * 17.13) - 0.5;
		float mid = 1.0 - abs(dot(color, LUMA) * 2.0 - 1.0);
		color += n * GrainAmount * (0.35 + 0.65 * mid);
	}

	return saturate(color);
}

technique MVM_Look <
	ui_label = "MVM Look (cs2-mvm-tool)";
	ui_tooltip = "Sharpen, chromatic aberration, depth fog, color, vignette, grain";
>
{
	pass
	{
		VertexShader = PostProcessVS;
		PixelShader = PS_MVMLook;
	}
}
