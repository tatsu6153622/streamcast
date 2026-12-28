package com.streamcast.app.auth

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.lifecycleScope
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.prefs.AppPrefs
import kotlinx.coroutines.launch
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.UUID

/**
 * AndroidKeyStore ハードウェアECDSA鍵 + AndroidX BiometricPrompt による生体認証ログインヘルパー。
 * 指紋認証・顔認証・端末認証をサーバー発行の1回限りチャレンジ署名で安全に検証します。
 */
object BiometricAuthHelper {
    private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
    private const val KEY_ALIAS = "streamcast_biometric_ec_key_v1"

    fun canAuthenticate(context: Context): Boolean {
        val bm = BiometricManager.from(context)
        val authenticators = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            BiometricManager.Authenticators.BIOMETRIC_STRONG or BiometricManager.Authenticators.DEVICE_CREDENTIAL
        } else {
            BiometricManager.Authenticators.BIOMETRIC_WEAK
        }
        return bm.canAuthenticate(authenticators) == BiometricManager.BIOMETRIC_SUCCESS
    }

    private fun buildPromptInfo(title: String, subtitle: String): BiometricPrompt.PromptInfo {
        val b = BiometricPrompt.PromptInfo.Builder()
            .setTitle(title)
            .setSubtitle(subtitle)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            b.setAllowedAuthenticators(
                BiometricManager.Authenticators.BIOMETRIC_STRONG or BiometricManager.Authenticators.DEVICE_CREDENTIAL
            )
        } else {
            b.setNegativeButtonText("キャンセル")
        }
        return b.build()
    }

    private fun ensureEcKeyPair(): ByteArray {
        val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        try {
            if (ks.containsAlias(KEY_ALIAS)) ks.deleteEntry(KEY_ALIAS)
        } catch (_: Exception) {}

        val kpg = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE_PROVIDER)
        val spec = KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256)
            .build()
        kpg.initialize(spec)
        val kp = kpg.generateKeyPair()
        return kp.public.encoded // X.509 SPKI DER
    }

    private fun signChallenge(challenge: String): String {
        val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        val entry = ks.getEntry(KEY_ALIAS, null) as? KeyStore.PrivateKeyEntry
            ?: throw IllegalStateException("端末の生体認証鍵が見つかりません。再登録してください。")
        val sig = Signature.getInstance("SHA256withECDSA")
        sig.initSign(entry.privateKey)
        sig.update(challenge.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(sig.sign(), Base64.NO_WRAP)
    }

    fun registerBiometric(
        activity: FragmentActivity,
        api: StreamCastApi,
        prefs: AppPrefs,
        username: String,
        onResult: (ok: Boolean, message: String) -> Unit
    ) {
        if (!canAuthenticate(activity)) {
            onResult(false, "この端末では生体認証が利用できません")
            return
        }
        val executor = ContextCompat.getMainExecutor(activity)
        val prompt = BiometricPrompt(activity, executor, object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                activity.lifecycleScope.launch {
                    try {
                        val spkiDer = ensureEcKeyPair()
                        val spkiB64 = Base64.encodeToString(spkiDer, Base64.NO_WRAP)
                        val credId = "and_${UUID.randomUUID().toString().replace("-", "").take(20)}"
                        val deviceName = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifBlank { "Android 端末" }
                        val (ok, msg) = api.registerBiometricKey(credId, spkiB64, deviceName)
                        if (ok) {
                            prefs.biometricCredentialId = credId
                            prefs.biometricUsername = username
                        }
                        onResult(ok, msg)
                    } catch (e: Exception) {
                        onResult(false, e.message ?: "生体認証キーの作成に失敗しました")
                    }
                }
            }

            override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                if (errorCode != BiometricPrompt.ERROR_USER_CANCELED && errorCode != BiometricPrompt.ERROR_NEGATIVE_BUTTON) {
                    onResult(false, errString.toString())
                }
            }
        })
        prompt.authenticate(buildPromptInfo("生体認証ログインを登録", "指紋または顔認証で本人確認してください"))
    }

    fun loginWithBiometric(
        activity: FragmentActivity,
        api: StreamCastApi,
        prefs: AppPrefs,
        onResult: (ok: Boolean, message: String) -> Unit
    ) {
        val credId = prefs.biometricCredentialId
        if (credId.isBlank()) {
            onResult(false, "この端末の生体認証はまだ登録されていません")
            return
        }
        if (!canAuthenticate(activity)) {
            onResult(false, "この端末では生体認証が利用できません")
            return
        }
        val executor = ContextCompat.getMainExecutor(activity)
        val prompt = BiometricPrompt(activity, executor, object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                activity.lifecycleScope.launch {
                    try {
                        val (chOk, challengeOrErr) = api.requestBiometricChallenge(credId)
                        if (!chOk) {
                            onResult(false, challengeOrErr)
                            return@launch
                        }
                        val sigB64 = signChallenge(challengeOrErr)
                        val res = api.verifyBiometricLogin(credId, challengeOrErr, sigB64)
                        onResult(res.ok, res.message)
                    } catch (e: Exception) {
                        onResult(false, e.message ?: "生体認証ログインに失敗しました")
                    }
                }
            }

            override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                if (errorCode != BiometricPrompt.ERROR_USER_CANCELED && errorCode != BiometricPrompt.ERROR_NEGATIVE_BUTTON) {
                    onResult(false, errString.toString())
                }
            }
        })
        val sub = prefs.biometricUsername.takeIf { it.isNotBlank() }?.let { "@$it としてログイン" } ?: "指紋または顔認証でログイン"
        prompt.authenticate(buildPromptInfo("StreamCast に生体認証ログイン", sub))
    }

    fun clearLocalRegistration(prefs: AppPrefs) {
        prefs.biometricCredentialId = ""
        prefs.biometricUsername = ""
        try {
            val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
            if (ks.containsAlias(KEY_ALIAS)) ks.deleteEntry(KEY_ALIAS)
        } catch (_: Exception) {}
    }
}
