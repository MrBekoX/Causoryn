<?php
require __DIR__ . '/old.php';
require __DIR__ . '/../request/acme-forms/acme-forms.php';
echo acme_forms_render_field( ' x ' ), "\n";
echo basename( ( new ReflectionMethod( 'Acme_Forms_Sanitizer', 'clean' ) )->getFileName() ), "\n";
