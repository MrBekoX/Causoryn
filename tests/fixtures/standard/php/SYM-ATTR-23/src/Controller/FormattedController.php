<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

final class FormattedController extends AbstractController
{
    #[Route(
        '/formatted', // the path
        name: 'formatted',
        methods: [
            'GET',
            'POST', // both
        ],
    )]
    public function a(): Response
    {
        return new Response('a');
    }
}
