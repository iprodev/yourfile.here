import 'package:material_ui/material_ui.dart';

import '../app.dart';
import '../backend.dart';
import '../i18n.dart';
import '../theme.dart';
import '../widgets.dart';

/// A relay of one's own in a click, with a setup link for this app.
const yourTurn = 'https://github.com/iprodev/YourTURN';

/// How each use is named and explained, as the web app does.
String _label(RelayMode mode) => switch (mode) {
  RelayMode.alongside => t('Alongside ours'),
  RelayMode.instead => t('Instead of ours'),
  RelayMode.always => t('Always'),
};

String _hint(RelayMode mode) => switch (mode) {
  RelayMode.alongside => t('When the devices can’t connect directly, this device tries yours first, then ours.'),
  RelayMode.instead => t('When the devices can’t connect directly, this device uses yours, never ours.'),
  RelayMode.always => t(
    'Everything this device sends and receives goes through yours, even when it could connect directly. The other device doesn’t see this one’s address.',
  ),
};

enum _Said { works, refused, unreachable, noUdp, badAddress, missing, saved }

/// This device's own relay (a TURN server): typed in, or taken from a setup
/// link or code (YourTURN makes them), tested, and used by every connection.
class RelayPage extends StatefulWidget {
  const RelayPage({super.key});

  @override
  State<RelayPage> createState() => _RelayPageState();
}

class _RelayPageState extends State<RelayPage> {
  final _address = TextEditingController();
  final _username = TextEditingController();
  final _password = TextEditingController();
  RelayMode _mode = RelayMode.alongside;
  RelaySetting? _saved;

  /// One from a setup link or code, waiting for a yes.
  RelaySetting? _offered;
  _Said? _said;
  bool _checking = false;
  bool _loaded = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_loaded) return;
    _loaded = true;
    Services.of(context).device.relay().then((relay) {
      if (!mounted || relay == null) return;
      setState(() => _saved = relay);
      _fill(relay);
    });
  }

  @override
  void dispose() {
    _address.dispose();
    _username.dispose();
    _password.dispose();
    super.dispose();
  }

  void _fill(RelaySetting relay) {
    _address.text = relay.urls.join(' ');
    _username.text = relay.username;
    _password.text = relay.password;
    _mode = relay.mode;
  }

  /// What's in the form, or what's wrong with it.
  (RelaySetting?, _Said?) _draft() {
    final backend = Services.of(context).backend;
    if (!backend.relayAddresses(_address.text)) return (null, _Said.badAddress);
    final relay = backend.relayOf(_address.text, _username.text.trim(), _password.text, _mode);
    if (relay == null) return (null, _Said.missing);
    if (!backend.relayUsable(relay)) return (null, _Said.noUdp);
    return (relay, null);
  }

  Future<void> _use(RelaySetting relay) async {
    final services = Services.of(context);
    await services.device.setRelay(relay);
    services.backend.useRelay(relay);
    if (!mounted) return;
    setState(() {
      _saved = relay;
      _offered = null;
      _said = _Said.saved;
    });
    _fill(relay);
    // Whether this device reaches it is worth knowing now, not mid-transfer.
    await _check(relay);
  }

  Future<void> _check(RelaySetting relay) async {
    setState(() => _checking = true);
    final result = await Services.of(context).backend.checkRelay(relay);
    if (!mounted) return;
    setState(() {
      _checking = false;
      _said = switch (result) {
        RelayCheck.works => _Said.works,
        RelayCheck.refused => _Said.refused,
        RelayCheck.unreachable => _Said.unreachable,
        RelayCheck.noUdp => _Said.noUdp,
      };
    });
  }

  Future<void> _remove() async {
    final services = Services.of(context);
    await services.device.setRelay(null);
    services.backend.useRelay(null);
    if (!mounted) return;
    setState(() {
      _saved = null;
      _said = null;
      _address.clear();
      _username.clear();
      _password.clear();
      _mode = RelayMode.alongside;
    });
  }

  Future<void> _scan() async {
    final services = Services.of(context);
    final text = await services.device.scanCode(
      context,
      title: t('Scan a setup code'),
      hint: t('Point the camera at the relay’s setup code, from YourTURN or another device.'),
    );
    if (text == null || !mounted) return;
    final relay = services.backend.relayFromLink(text);
    setState(() {
      _offered = relay;
      _said = null;
    });
    if (relay == null) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(t('That QR code isn’t a setup code for a relay.'))));
    }
  }

  void _showCode(RelaySetting relay) {
    final link = Services.of(context).backend.relayLink(relay);
    showSheet<void>(
      context,
      Sheet(
        title: t('Setup link for your own relay'),
        children: [Center(child: QrView(link, size: 260))],
      ),
    );
  }

  String? _saying() => switch (_said) {
    null => null,
    _Said.works => t('It works.'),
    _Said.refused => t('The relay turned down this username or password.'),
    _Said.unreachable => t('Couldn’t reach the relay. Check the address, and that this device can reach it.'),
    _Said.noUdp => t('The app reaches a relay over UDP only. Add its turn: address without ?transport=tcp.'),
    _Said.badAddress => t('Enter the relay’s address, starting with turn: or turns:.'),
    _Said.missing => t('Enter its username and password too.'),
    _Said.saved => t('Saved. This device uses it from now on.'),
  };

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final services = Services.of(context);
    final body = type(15, 450, color: p.inkSoft, height: 1.45);
    final label = type(14.5, 650, color: p.ink);
    final saying = _saying();
    final good = _said == _Said.works || _said == _Said.saved;
    Widget field(TextEditingController controller, String name, {String hint = '', bool secret = false}) => Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(name, style: label),
        const SizedBox(height: 6),
        TextField(
          controller: controller,
          obscureText: secret,
          autocorrect: false,
          enableSuggestions: false,
          textDirection: TextDirection.ltr,
          style: type(16, 500, color: p.ink),
          decoration: fieldDecoration(context, hint: hint),
          onChanged: (text) {
            // A whole setup link pasted here: offered like one scanned.
            final relay = controller == _address ? services.backend.relayFromLink(text) : null;
            setState(() {
              if (relay != null) _offered = relay;
              _said = null;
            });
          },
        ),
      ],
    );
    final offered = _offered;
    return Screen(
      back: true,
      children: [
        Text(t('Your own relay'), style: type(30, 800, color: p.ink, spacing: -0.8)),
        const SizedBox(height: 8),
        Text(
          t(
            'Connections can go through a relay of your own (a TURN server), on your network or wherever you like. Files stay encrypted on the way.',
          ),
          style: body,
        ),
        if (_saved == null && offered == null) ...[
          const SizedBox(height: 8),
          Linked(
            t('Don’t have one? {yourturn} sets one up on your computer or phone in a click.'),
            links: {'yourturn': ('YourTURN', () => services.device.open(yourTurn))},
            style: body,
          ),
        ],
        const SizedBox(height: 14),
        if (offered == null)
          Align(
            alignment: AlignmentDirectional.centerStart,
            child: Pill(t('Scan a setup code'), kind: PillKind.line, icon: Icons.qr_code_scanner, onPressed: _scan),
          )
        else
          Container(
            decoration: BoxDecoration(
              color: p.bg,
              borderRadius: BorderRadius.circular(24),
              border: Border.all(color: p.ink, width: 1.5),
            ),
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(t('Use this relay on this device?'), style: type(18, 750, color: p.ink)),
                const SizedBox(height: 8),
                Text(offered.urls.join(' '), textDirection: TextDirection.ltr, style: type(15, 600, color: p.ink)),
                const SizedBox(height: 6),
                Text(_hint(offered.mode), style: body),
                const SizedBox(height: 14),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    Pill(t('Use it'), kind: PillKind.green, onPressed: () => _use(offered)),
                    Pill(t('Cancel'), kind: PillKind.line, onPressed: () => setState(() => _offered = null)),
                  ],
                ),
              ],
            ),
          ),
        const SizedBox(height: 20),
        field(_address, t('Address'), hint: 'turn:192.168.1.10:3478'),
        const SizedBox(height: 14),
        field(_username, t('Username')),
        const SizedBox(height: 14),
        field(_password, t('Password'), secret: true),
        const SizedBox(height: 18),
        Text(t('How this device uses it'), style: label),
        const SizedBox(height: 6),
        RadioGroup<RelayMode>(
          groupValue: _mode,
          onChanged: (mode) => setState(() {
            if (mode != null) _mode = mode;
            _said = null;
          }),
          child: Column(
            children: [
              for (final mode in RelayMode.values)
                RadioListTile<RelayMode>(
                  value: mode,
                  contentPadding: EdgeInsets.zero,
                  activeColor: p.accent,
                  title: Text(_label(mode), style: type(16, 650, color: p.ink)),
                  subtitle: Text(_hint(mode), style: type(13.5, 450, color: p.inkSoft, height: 1.35)),
                ),
            ],
          ),
        ),
        const SizedBox(height: 10),
        if (saying != null) ...[
          Text(saying, style: type(15, 600, color: good ? p.ink : p.alert, height: 1.4)),
          const SizedBox(height: 12),
        ],
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            Pill(
              t('Save'),
              kind: PillKind.solid,
              onPressed: () {
                final (relay, problem) = _draft();
                if (relay == null) return setState(() => _said = problem);
                _use(relay);
              },
            ),
            Pill(
              _checking ? t('Testing…') : t('Test'),
              kind: PillKind.line,
              onPressed: _checking
                  ? null
                  : () {
                      final (relay, problem) = _draft();
                      if (relay == null) return setState(() => _said = problem);
                      _check(relay);
                    },
            ),
            if (_saved != null) Pill(t('Remove'), kind: PillKind.line, onPressed: _remove),
          ],
        ),
        if (_saved != null) ...[
          const SizedBox(height: 22),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              Pill(
                t('Copy setup link'),
                kind: PillKind.line,
                icon: Icons.copy,
                onPressed: () async {
                  await services.device.copy(services.backend.relayLink(_saved!));
                  if (context.mounted) {
                    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(t('Copied'))));
                  }
                },
              ),
              Pill(t('QR code'), kind: PillKind.line, icon: Icons.qr_code_2, onPressed: () => _showCode(_saved!)),
            ],
          ),
        ],
      ],
    );
  }
}
