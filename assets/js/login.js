(function () {
  'use strict';
  var mode = 'login';
  var tabLogin = document.getElementById('tab-login');
  var tabRegister = document.getElementById('tab-register');
  var form = document.getElementById('auth-form');
  var usernameInput = document.getElementById('auth-username');
  var passwordInput = document.getElementById('auth-password');
  var submitBtn = document.getElementById('auth-submit');
  var errorEl = document.getElementById('login-error');
  var consentRow = document.getElementById('consent-row');
  var consentInput = document.getElementById('auth-consent');

  function setMode(next) {
    mode = next;
    tabLogin.classList.toggle('is-active', mode === 'login');
    tabRegister.classList.toggle('is-active', mode === 'register');
    submitBtn.textContent = mode === 'login' ? 'Entrar' : 'Crear cuenta';
    passwordInput.setAttribute('autocomplete', mode === 'login' ? 'current-password' : 'new-password');
    passwordInput.placeholder = mode === 'login' ? 'Contraseña' : 'Contraseña (mín. 8 caracteres)';
    consentRow.classList.toggle('hidden', mode !== 'register');
    consentInput.required = mode === 'register';
    hideError();
  }
  function showError(message) {
    errorEl.textContent = message;
    errorEl.classList.add('is-visible');
  }
  function hideError() {
    errorEl.textContent = '';
    errorEl.classList.remove('is-visible');
  }
  tabLogin.addEventListener('click', function () { setMode('login'); });
  tabRegister.addEventListener('click', function () { setMode('register'); });

  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    hideError();
    if (mode === 'register' && !consentInput.checked) {
      showError('Debes aceptar que tus avisos se compartan para crear la cuenta.');
      return;
    }
    submitBtn.disabled = true;
    try {
      var response = await fetch(mode === 'login' ? '/api/auth/login' : '/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          username: usernameInput.value.trim(),
          password: passwordInput.value,
        }),
      });
      var data = await response.json().catch(function () { return {}; });
          if (!response.ok) {
            if (response.status === 409) showError('Ese usuario ya existe. Prueba a entrar.');
            else if (response.status === 401 && data.error === 'account_suspended') showError('Esta cuenta está suspendida. Contacta al administrador para más información.');
            else if (response.status === 401) showError('Usuario o contraseña incorrectos.');
        else if (response.status === 429) showError('Demasiados intentos. Espera un minuto.');
        else if (response.status === 403 && data.error === 'registration_disabled') showError('El registro está desactivado. Pide una cuenta al administrador.');
        else if (response.status === 400) showError('Revisa el usuario (3–32 caracteres) y la contraseña (mín. 8).');
        else showError('No se pudo completar la solicitud.');
        return;
      }
      window.location.href = '/';
    } catch (error) {
      showError('Sin conexión con el servidor.');
    } finally {
      submitBtn.disabled = false;
    }
  });

  (async function () {
    try {
      var response = await fetch('/api/auth/me', { credentials: 'same-origin' });
      if (response.ok) window.location.href = '/';
    } catch (error) {}
  })();
})();
