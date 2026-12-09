<?php
class A_Forms { public static function version() { return '1.0'; } }
class A_Sanitizer { public static function clean( $value ) { return 'v1:' . $value; } }
class B_Forms { public static function version() { return '1.0'; } }
class B_Sanitizer { public static function clean( $value ) { return 'v1:' . $value; } }
class C_Forms { public static function version() { return '1.0'; } }
class C_Sanitizer { public static function clean( $value ) { return 'v1:' . $value; } }
class D_Forms { public static function version() { return '1.0'; } }
class D_Sanitizer { public static function clean( $value ) { return 'v1:' . $value; } }
