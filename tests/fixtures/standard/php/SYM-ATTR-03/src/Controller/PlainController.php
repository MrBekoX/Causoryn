<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

final class PlainController extends AbstractController
{
    #[Route('list')]
    public function a(): Response
    {
        return new Response('a');
    }
}
