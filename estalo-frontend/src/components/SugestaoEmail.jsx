import { useEffect, useState } from "react";
import { emailSugerido } from "../emailSugerido.js";

/** "Você quis dizer ana@gmail.com?" logo abaixo do campo de email. Espera a
 *  pessoa parar de digitar: "gmail.co" é só o meio de "gmail.com". */
export default function SugestaoEmail({ email, aoUsar }) {
  const [parado, setParado] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setParado(email), 600);
    return () => clearTimeout(t);
  }, [email]);

  const sugerido = parado === email ? emailSugerido(email) : "";
  return (
    <div role="status">
      {sugerido && (
        <button type="button" className="sugestao-email" onClick={() => aoUsar(sugerido)}>
          Você quis dizer <b>{sugerido}</b>?
        </button>
      )}
    </div>
  );
}
