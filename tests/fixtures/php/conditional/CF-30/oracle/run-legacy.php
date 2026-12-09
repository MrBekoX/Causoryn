<?php
$GLOBALS['acme_modern'] = false;
require __DIR__ . '/ext-legacy.php';
require __DIR__ . '/../request/compat.php';
require __DIR__ . '/../request/coll.php';
echo Acme_Compat::f(), ' ', ( new Acme_Compat() )->g(), ' ', Acme_Compat::h(), ' ', get_class( Acme_Compat::make() ), ' ', Acme_Both::f(), ' ', ( new Acme_Both() )->g(), ' ', ( new Acme_Same() )->g(), "\n";
echo ( new ReflectionMethod( 'Acme_Compat', 'f' ) )->getStartLine(), ' ', ( new ReflectionMethod( 'Acme_Compat', 'x' ) )->getDeclaringClass()->getName(), "\n";
echo ( new Acme\Support\Acme_Coll() )->only1(), "\n";
foreach ( array( 'Acme_Compat', 'Acme_Both', 'Acme_Same' ) as $c ) {
	echo $c, ' extends ', get_parent_class( $c ) ?: '-', "\n";
}
