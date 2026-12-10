<?php
require __DIR__ . '/other.php';
chdir( __DIR__ . '/../request/pc' );
require __DIR__ . '/../request/pa/index.php';
require __DIR__ . '/../request/pb/acme.php';
require __DIR__ . '/../request/pc/c.php';
require __DIR__ . '/../request/pd/d.php';
echo a_price( 5 ), ' | ', b_run(), ' | ', c_run(), ' | ', d_run(), "\n";
foreach ( array( 'A_Format', 'B_Util', 'C_Util', 'D_Util' ) as $c ) {
	echo $c, ' ', basename( ( new ReflectionClass( $c ) )->getFileName() ), "\n";
}
