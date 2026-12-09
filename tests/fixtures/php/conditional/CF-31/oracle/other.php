<?php
// another copy of the plugins, loaded first: it has run the loaders
$GLOBALS['a_loader'] = 'loader A 1.0';
$GLOBALS['b_loader'] = 'loader B 1.0';
class A_Sanitizer { public static function clean( $value ) { return 'v1:' . $value; } }
class B_Sanitizer { public static function clean( $value ) { return 'v1:' . $value; } }
