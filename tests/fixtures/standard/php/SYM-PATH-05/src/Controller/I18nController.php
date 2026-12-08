<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

final class I18nController extends AbstractController
{
    #[Route(path: ['en' => '/about-us', 'nl' => '/over-ons'], name: 'about')]
    public function a(): Response
    {
        return new Response('a');
    }
}
