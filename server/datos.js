// Datos de referencia del IMSS empaquetados con el código.
// Se importan como módulos JSON para que funcionen igual en Node y en Cloudflare Workers
// (Workers no tiene sistema de archivos).
import uma from '../database/uma.json' with { type: 'json' };
import salariosMinimos from '../database/salarios-minimos.json' with { type: 'json' };
import cesantiaVejez from '../database/cesantia-vejez.json' with { type: 'json' };
import cuotaSocial from '../database/cuota-social.json' with { type: 'json' };
import modalidad33Cuotas from '../database/modalidad-33-cuotas.json' with { type: 'json' };
import divisionesOcupacionales from '../database/divisiones-ocupacionales.json' with { type: 'json' };

export { uma, salariosMinimos, cesantiaVejez, cuotaSocial, modalidad33Cuotas, divisionesOcupacionales };
import cuotasImss from '../database/cuotas-imss.json' with { type: 'json' };
import pensionLey73 from '../database/pension-ley73.json' with { type: 'json' };
import inpc from '../database/inpc.json' with { type: 'json' };

export { cuotasImss, pensionLey73, inpc };
