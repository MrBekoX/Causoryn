<?php
// the working directory holds a file of the same name: include_path is '.', so PHP finds it before the directory of the script
chdir( __DIR__ . '/cwd' );
require __DIR__ . '/../request/pe/e.php';
echo e_run(), "\n";
echo dirname( ( new ReflectionClass( 'E_Util' ) )->getFileName() ), "\n";
