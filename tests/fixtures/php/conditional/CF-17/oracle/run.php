<?php
require __DIR__ . '/other.php';
require __DIR__ . '/../request/loader.php';
require __DIR__ . '/../request/use.php';
// none of the guarded includes ran: every L<n> is the copy of the other plugin
foreach ( range( 1, 8 ) as $i ) {
	echo basename( ( new ReflectionClass( "L$i" ) )->getFileName() ), ' ';
}
echo "\n";
