<?php
// a WP-CLI command file: the CLI loads it on its own
require_once dirname( __DIR__ ) . '/src/class-plug-core.php';

function plug_cli() {
	return Plug_Core::go();
}
