import type { FrontendLocaleSchema } from "./en";

export const fr: {
  [Section in keyof FrontendLocaleSchema]: {
    [Key in keyof FrontendLocaleSchema[Section]]: string;
  };
} = {
  checkout: {
    title: "Paiement Mobile Money",
    subtitle:
      "Transfert Mobile Money rapide et securise en Afrique de l'Ouest et du Centre",
    amountLabel: "Montant",
    phoneLabel: "Numero de telephone Mobile Money",
    providerLabel: "Choisir un operateur",
    corridorLabel: "Corridor de paiement",
    feeLabel: "Frais de reseau",
    totalLabel: "Total a payer",
    confirmButton: "Confirmer le paiement",
    cancelButton: "Annuler",
    processing:
      "En attente de confirmation Mobile Money sur votre telephone...",
    success: "Paiement confirme ! Les fonds sont en cours de reglement.",
    retryButton: "Reessayer",
  },
  kyc: {
    promptTitle: "Verification d'identite requise",
    promptSubtitle:
      "Completez la verification KYC pour debloquer des plafonds CEMAC/UEMOA plus eleves.",
    idDocumentLabel: "Carte nationale d'identite ou passeport",
    selfiePrompt: "Prenez un selfie net correspondant a votre piece d'identite",
    tierUpgradeRequired:
      "Ce transfert depasse votre plafond actuel. Veuillez passer au niveau KYC superieur.",
    pendingReview:
      "Vos documents sont en cours de verification par la conformite.",
    verified: "Votre identite a ete verifiee.",
    rejected:
      "La verification n'a pas pu aboutir. Veuillez soumettre des documents lisibles.",
    submitButton: "Soumettre la verification",
  },
  errors: {
    MTN_CM_TIMEOUT:
      "MTN Mobile Money Cameroun n'a pas repondu a temps. Composez *126# ou reessayez.",
    MTN_CM_INSUFFICIENT_FUNDS:
      "Solde MTN Mobile Money Cameroun insuffisant pour effectuer ce transfert.",
    MTN_CM_INVALID_NUMBER:
      "Numero MTN Cameroun invalide. Format attendu : +237 67x / 68x / 650-654.",
    MTN_CM_USSD_REJECTED:
      "La validation USSD MTN MoMo Cameroun a ete annulee ou a expire.",
    ORANGE_CM_TIMEOUT:
      "La requete Orange Money Cameroun a expire. Confirmez via #150# puis reessayez.",
    ORANGE_CM_INSUFFICIENT_FUNDS:
      "Solde Orange Money Cameroun insuffisant pour cette transaction.",
    ORANGE_CM_INVALID_PIN:
      "La verification du code secret Orange Money Cameroun a echoue.",
    ORANGE_SN_TIMEOUT:
      "Orange Money Senegal n'a pas repondu a temps. Verifiez via #144# et reessayez.",
    ORANGE_SN_INSUFFICIENT_FUNDS:
      "Solde Orange Money Senegal (XOF) insuffisant pour cette transaction.",
    ORANGE_SN_OTP_EXPIRED:
      "Votre code OTP Orange Money Senegal a expire. Generez un nouveau code via #144#391#.",
    ORANGE_SN_LIMIT_EXCEEDED:
      "Plafond de transaction Orange Money Senegal depasse pour votre niveau de compte.",
    DEFAULT: "Une erreur inattendue est survenue. Veuillez reessayer.",
  },
};
