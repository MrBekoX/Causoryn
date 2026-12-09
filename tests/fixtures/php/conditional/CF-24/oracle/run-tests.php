<?php
// the program PHPUnit starts: the bootstrap, then the tests
require __DIR__ . '/../request/acme-forms/tests/bootstrap.php';
echo acme_forms_render_field( ' x ' ), "\n";
echo basename( ( new ReflectionMethod( 'Acme_Forms_Sanitizer', 'clean' ) )->getFileName() ), "\n";
