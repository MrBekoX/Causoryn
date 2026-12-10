<?php
require_once __DIR__ . '/src/class-plug-core.php';
require_once __DIR__ . '/src/class-plug-util.php';

function plug_uninstall() {
	return Plug_Core::go() . '+' . Plug_Util::go();
}
