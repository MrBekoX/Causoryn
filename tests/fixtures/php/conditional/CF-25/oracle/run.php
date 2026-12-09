<?php
require __DIR__ . '/wp.php';
require __DIR__ . '/other.php';
require __DIR__ . '/../request/acme/acme.php';
echo acme_twice(), "\n";
echo acme_lib(), "\n";
echo basename( ( new ReflectionMethod( 'Acme_Util', 'x' ) )->getFileName() ), ' ', basename( ( new ReflectionMethod( 'Acme_Lib', 'v' ) )->getFileName() ), "\n";
