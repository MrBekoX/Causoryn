<?php
// a copy of E_Util that was declared first: the unguarded include of the request copy is a fatal error, so no other body can run
require __DIR__ . '/wp.php';
class E_Util {
	public static function x() {
		return 'other E util';
	}
}
require __DIR__ . '/../request/pe/e.php';
echo E_Util::x(), "\n";
