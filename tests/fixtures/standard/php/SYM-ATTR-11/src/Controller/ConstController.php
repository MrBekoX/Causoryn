<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

final class ConstController extends AbstractController
{
    #[Route('/a', methods: [Request::METHOD_POST])]
    public function a(): Response
    {
        return new Response('a');
    }

    #[Route('/b', methods: ['GET', Request::METHOD_PUT])]
    public function b(): Response
    {
        return new Response('b');
    }
}
