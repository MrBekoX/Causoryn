<?php
class A_Money {}
class A_Format { public static function price( $amount ) { return 'other copy: ' . $amount; } }
class B_Lib { public static function v() { return 'other-lib'; } }
class B_Util { public static function x() { return 'other-util'; } }
class C_Lib { public static function v() { return 'other-lib'; } }
class C_Util { public static function x() { return 'other-util'; } }
