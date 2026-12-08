<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\Routing;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute;
use Symfony\Component\Routing\Attribute\Route as R;

final class AliasController extends AbstractController
{
    #[R('/alias')]
    public function a(): Response
    {
        return new Response('a');
    }

    #[Attribute\Route('/nsimport')]
    public function b(): Response
    {
        return new Response('b');
    }

    #[\Symfony\Component\Routing\Attribute\Route('/fq')]
    public function c(): Response
    {
        return new Response('c');
    }

    #[Routing\Attribute\Route('/partial')]
    public function d(): Response
    {
        return new Response('d');
    }
}
