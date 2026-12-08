<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

final class FirstController extends AbstractController
{
    #[Route('/first')]
    public function a(): Response
    {
        return new Response('a');
    }
}

final class SecondController extends AbstractController
{
    #[Route('/second')]
    public function b(): Response
    {
        return new Response('b');
    }
}
